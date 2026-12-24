// Runs extension/background.js as Chrome would, with a fake `chrome` and a fake WhatsApp tab, against
// the real server with mock voices. Time in the worker runs 10 times faster.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, it } from "node:test";
import vm from "node:vm";
import WebSocket from "ws";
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
  send(m: Msg) {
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
function startWorker(port: () => number, storage = noStorage()) {
  const sent: Msg[] = [];
  const sockets = new Set<WebSocket>();
  const timers = new Set<NodeJS.Timeout>();
  const slow = new Map<number, () => void>();
  const connected: Array<(p: Relay) => void> = [];
  let alive = true;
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
    override send(data: string) {
      sent.push(JSON.parse(data) as Msg);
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

  vm.runInNewContext(SOURCE, {
    chrome: {
      runtime: { onConnect: { addListener: (fn: (p: Relay) => void) => connected.push(fn) } },
      storage: { local: area(storage.local), session: area(storage.session) },
    },
    WebSocket: ExtensionWebSocket,
    setTimeout: schedule(setTimeout),
    setInterval: schedule(setInterval),
    clearTimeout: clear,
    clearInterval: clear,
    Date: { now: () => startedAt + (Date.now() - startedAt) * SPEED },
  });

  const worker = {
    sent,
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
  let handle: GatewayServerHandle | null = null;
  let port = 0;
  const server = {
    port: () => port,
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

async function startCall(server: { port: () => number }, storage?: Storage) {
  const worker = startWorker(server.port, storage);
  const tab = worker.open();
  tab.call("connected");
  await until(() => worker.count("call.greeting_done"), "the greeting to finish");
  return { worker, tab };
}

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
});

it("greets by itself once switched on, and sends nothing from the customer before the greeting has played", async () => {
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
  assert.equal(tab.last("state")!.status, "connecting");
  assert.deepEqual(worker.types(), [], "nothing is sent while it rings");

  tab.playsVoices = false;
  tab.call("connected");
  const greeting = (await until(() => tab.greetings()[0], "greeting"));
  assert.equal(greeting.to, "customer");
  tab.say("customer");
  tab.say("owner");
  await sleep(50);
  assert.equal(worker.chunks("shopper"), 0);
  assert.equal(worker.count("call.greeting_done"), 0);

  tab.send({ type: "voice-end", to: "customer", id: greeting.id });
  tab.say("customer");
  await until(() => worker.chunks("shopper"), "customer audio");
  assert.ok(worker.types().indexOf("call.greeting_done") < worker.sent.filter((m) => m.type !== "ping")
    .findIndex((m) => m.direction === "shopper"));
  assert.deepEqual(worker.sent.find((m) => m.type === "call.start")!.pair, { shopper: "hi", stylist: "en" });
  assert.deepEqual(
    [tab.last("state")!.status, tab.last("state")!.on, tab.last("state")!.problem],
    ["live", true, null],
  );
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
  assert.equal(tab.greetings().length, 1);
  assert.equal(tab.last("translate")!.on, true);
});

it("plays the greeting from the start when it was cut off by the switch", async () => {
  const server = await startServer();
  const worker = startWorker(server.port);
  const tab = worker.open();
  tab.playsVoices = false;
  tab.call("connected");
  await until(() => tab.greetings()[0], "greeting");
  tab.send({ type: "set", on: false });
  tab.send({ type: "set", on: true });
  tab.playsVoices = true;
  await until(() => worker.count("call.greeting_done"), "second greeting");
  assert.equal(tab.greetings().length, 2);
});

it("greets in a new customer language, once each, and not for a new owner language", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  const sessions = () => worker.sent.filter((m) => m.type === "call.start").map((m) => `${m.pair.shopper}-${m.pair.stylist}`);

  tab.send({ type: "set", ownerLang: "te" });
  await until(() => sessions().length === 2, "new session");
  await until(() => worker.count("call.greeting_done") === 2, "open again");
  assert.equal(tab.greetings().length, 1);

  tab.send({ type: "set", customerLang: "ta" });
  await until(() => worker.count("call.greeting_done") === 3, "Tamil greeting");
  assert.equal(tab.greetings().length, 2);

  tab.send({ type: "set", customerLang: "hi" });
  await until(() => worker.count("call.greeting_done") === 4, "back to Hindi");
  assert.equal(tab.greetings().length, 2);
  assert.deepEqual(sessions(), ["hi-en", "hi-te", "ta-te", "hi-te"]);
  assert.deepEqual(worker.storage.local, { customerLang: "hi", ownerLang: "te", model: "gemini-live-1" });

  tab.send({ type: "set", customerLang: "klingon" });
  await sleep(50);
  assert.equal(sessions().length, 4);
});

it("starts a new session for another model, without greeting again", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  const models = () => worker.sent.filter((m) => m.type === "call.start").map((m) => m.model);

  tab.send({ type: "set", model: "gemini-3.8-live" });
  await until(() => worker.count("call.greeting_done") === 2, "open again");
  assert.deepEqual(models(), ["gemini-live-1", "gemini-3.8-live"]);
  assert.equal(tab.greetings().length, 1);
  assert.equal(worker.storage.local.model, "gemini-3.8-live");

  tab.send({ type: "set", model: "made-up" });
  await sleep(50);
  assert.equal(models().length, 2);
});

it("doesn't cut the greeting short when only the owner's language changes during it", async () => {
  const server = await startServer();
  const worker = startWorker(server.port);
  const tab = worker.open();
  tab.playsVoices = false;
  tab.call("connected");
  const { id } = await until(() => tab.greetings()[0], "greeting");
  const stops = tab.of("stop").length;
  tab.send({ type: "set", ownerLang: "te" });
  await sleep(50);
  assert.equal(tab.of("stop").length, stops);
  tab.send({ type: "voice-end", to: "customer", id });
  await until(() => worker.count("call.greeting_done"), "open");
  assert.equal(worker.sent.findLast((m) => m.type === "call.start")!.pair.stylist, "te");
  assert.equal(tab.greetings().length, 1);
});

it("gives the owner's voice back when the server isn't running, and translates once it is", async () => {
  const server = await startServer();
  await server.stop();
  const worker = startWorker(server.port);
  const tab = worker.open();
  tab.call("connected");
  await until(() => tab.last("translate")?.on, "translate on");
  await until(() => tab.last("state")!.problem === "Translator isn't running", "problem");
  assert.equal(tab.last("translate")!.on, false);
  assert.deepEqual([tab.last("state")!.on, tab.last("state")!.status], [true, "off"]);
  assert.equal(tab.sinceOn("translate").length, 2, "no flapping");

  await server.start();
  await until(() => worker.count("call.greeting_done"), "greeting after the server came back");
  assert.equal(tab.last("translate")!.on, true);
  assert.equal(tab.last("state")!.problem, null);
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
  assert.equal(tab.greetings().length, 1);
  assert.equal(tab.sinceOn("translate").some((m) => !m.on), false);
});

it("gives the voice back when the server stays away mid-call", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
  await server.stop();
  await until(() => tab.last("state")!.problem === "Translator isn't running", "problem");
  assert.equal(tab.last("translate")!.on, false);
});

it("picks the call up after Chrome restarts the worker, without greeting again", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  worker.kill();
  assert.deepEqual(worker.storage.session, {
    call: { id: "call-1", on: true, greeted: ["hi"], serverId: worker.storage.session.call.serverId },
  });
  assert.ok(worker.storage.session.call.serverId);

  const next = startWorker(server.port, worker.storage);
  const again = next.open();
  again.autoOn = false; // it was on before the restart
  again.call("connected");
  await until(() => next.count("call.greeting_done"), "picked up");
  assert.equal(next.count("call.greet"), 0);
  assert.deepEqual(again.of("translate"), [{ type: "translate", on: true }], "the own voice never slips out");
  assert.equal(again.of("state").every((m) => m.call), true);
  assert.equal(tab.greetings().length, 1);

  // Another call is greeted, and nothing about the last one is kept.
  again.call("none", null);
  await until(() => !next.storage.session.call, "forgotten");
  again.autoOn = true;
  again.call("connected", "call-2");
  await until(() => next.count("call.greet"), "greeting for the next call");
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
  assert.equal(tab.greetings().length, 1);
  assert.equal(tab.sinceOn("translate").some((m) => !m.on), false);
});

it("tries a failed greeting twice, then gives the owner's voice back", async () => {
  let calls = 0;
  const server = await startServer(() => ({
    tts: {
      async *synthesize() {
        calls += 1;
        yield { pcm16: Buffer.alloc(480), sampleRate: 24000, isFinal: false };
        throw new Error("down");
      },
    },
  }));
  const worker = startWorker(server.port);
  const tab = worker.open();
  tab.call("connected");
  await until(() => tab.last("state")?.problem === "Greeting didn't play", "problem");
  tab.say("customer");
  await sleep(300);
  assert.equal(calls, 2);
  assert.equal(tab.last("translate")!.on, false);
  assert.equal(worker.chunks("shopper"), 0);
  assert.equal(worker.count("call.greeting_done"), 0);
});

it("doesn't wait for ever for a greeting that the page never finishes", async () => {
  const server = await startServer();
  const worker = startWorker(server.port);
  const tab = worker.open();
  tab.playsVoices = false;
  tab.call("connected");
  await until(() => tab.last("state")?.problem === "Greeting didn't play", "problem");
  assert.equal(tab.last("translate")!.on, false);
  assert.equal(worker.count("call.greet"), 2);
});

it("waits with the greeting while the owner is muted", async () => {
  const server = await startServer();
  const worker = startWorker(server.port);
  const tab = worker.open();
  tab.playsVoices = false;
  tab.send({ type: "call", state: "connected", id: "call-1", muted: true });
  tab.switchedOn = true;
  tab.send({ type: "set", on: true });
  const { id } = await until(() => tab.greetings()[0], "greeting");
  await sleep(2600); // longer than both tries together
  assert.equal(tab.greetings().length, 1);
  tab.call("connected");
  tab.send({ type: "voice-end", to: "customer", id });
  await until(() => worker.count("call.greeting_done"), "open");
});

it("says so when the customer isn't heard at all, and stops saying so when they are", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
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
  let greeted = false;
  const server = await startServer((mock) => ({
    tts: {
      synthesize(opts) {
        if (greeted) throw new Error("down");
        greeted = true;
        return mock.tts.synthesize(opts);
      },
    },
  }));
  const { tab } = await startCall(server);
  for (const line of ["What is the price of this?", "The price is ₹18,500."]) {
    server.hears("stylist", line);
    await sleep(80);
  }
  assert.equal(tab.last("state")!.problem, "Not translated. Say it again");
  assert.equal(tab.last("translate")!.on, true);
  server.hears("stylist", "Shall I send it to you tomorrow?");
  await until(() => tab.last("state")!.problem === "Translation isn't working", "problem");
  assert.equal(tab.last("translate")!.on, false);
});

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
  assert.equal(tab.greetings().length, 1);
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
  await until(() => second.greetings().length, "its own greeting");
});

it("greets again when a reloaded tab reports a call, even under an id seen before", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  tab.close();
  await until(() => !worker.storage.session.call, "forgotten");
  worker.open().call("connected");
  await until(() => worker.count("call.greet") === 2, "a new greeting");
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
  await until(() => tab.last("state")!.problem === "Translator isn't running", "problem");
  assert.equal(tab.last("translate")!.on, false);
  const told = tab.of("translate").length;
  await sleep(600);
  assert.equal(tab.of("translate").length, told, "no flapping");
  crashing = false;
  await crash;
  await until(() => tab.last("translate")!.on, "back by itself");
});

it("gives the voice back within seconds when the greeting is late, and switches over once it is there", async () => {
  const server = await startServer((mock) => ({
    tts: {
      async *synthesize(opts) {
        await sleep(900); // 9 s for the worker
        yield* mock.tts.synthesize(opts);
      },
    },
  }));
  const worker = startWorker(server.port);
  const tab = worker.open();
  const start = Date.now();
  tab.call("connected");
  await until(() => tab.last("state")?.problem === "Greeting is delayed", "problem");
  assert.ok(Date.now() - start < 600);
  assert.equal(tab.last("translate")!.on, false);
  await until(() => worker.count("call.greeting_done"), "greeting");
  const types = tab.got.map((m) => (m.type === "translate" ? `translate ${m.on}` : m.type));
  assert.ok(types.lastIndexOf("translate true") < types.indexOf("voice"), "switched over before it plays");
  assert.equal(tab.last("state")!.problem, null);
});

it("doesn't take an empty greeting for the notice", async () => {
  const server = await startServer(() => ({
    tts: {
      async *synthesize() {
        yield { pcm16: Buffer.alloc(480), sampleRate: 24000, isFinal: true };
      },
    },
  }));
  const worker = startWorker(server.port);
  const tab = worker.open();
  tab.call("connected");
  await until(() => tab.last("state")?.problem === "Greeting didn't play", "problem");
  assert.equal(worker.count("call.greeting_done"), 0);
  assert.equal(tab.last("state")!.on, false);
  tab.send({ type: "set", on: true });
  await until(() => worker.count("call.greet") >= 3, "one click tries again");
});

it("forgets a greeting in another language when switched back during it", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  tab.playsVoices = false;
  tab.send({ type: "set", customerLang: "ta" });
  await until(() => tab.greetings().length === 2, "Tamil greeting");
  tab.send({ type: "set", customerLang: "hi" });
  await until(() => worker.count("call.greeting_done") === 2, "back to Hindi");
  await sleep(2600);
  tab.say("customer");
  assert.equal(tab.greetings().length, 2);
  await until(() => tab.last("state")!.problem === null, "no problem");
  assert.equal(tab.last("state")!.problem, null);
  assert.equal(tab.last("translate")!.on, true);
});

it("translates the customer after a worker restart, and greets again if the server was restarted without knowing", async () => {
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
  assert.equal(tab.greetings().length + again.greetings().length, 1);

  next.kill();
  delete next.storage.session.call.serverId;
  const third = startWorker(server.port, next.storage);
  const later = third.open();
  later.call("connected");
  await until(() => later.greetings().length === 1, "greeted again");
  await until(() => third.count("call.greeting_done") === 2, "open");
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

it("keeps waiting for a slow greeting instead of starting it over", async () => {
  const server = await startServer((mock) => ({
    tts: {
      async *synthesize(opts) {
        await sleep(460); // 4.6 s for the worker
        yield* mock.tts.synthesize(opts);
      },
    },
  }));
  const worker = startWorker(server.port);
  const tab = worker.open();
  tab.call("connected");
  const start = Date.now();
  await until(() => worker.count("call.greeting_done"), "greeting");
  assert.ok(Date.now() - start < 800);
  assert.equal(worker.count("call.greet"), 1);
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

it("doesn't switch off because lines were held back for their numbers", async () => {
  const server = await startServer((mock) => {
    const wrong = { ...mock.primaryTranslator, translate: async () => "नब्बे हज़ार रुपये" };
    return { translator: createTranslator({ primary: wrong, fallback: wrong, timeoutMs: 2000, storeWords: [] }) };
  });
  const { tab } = await startCall(server);
  for (let i = 1; i <= 4; i++) {
    server.hears("stylist", `The price of number ${i} is ₹18,500.`);
    await until(() => tab.of("tick").length === i, "alert");
    await sleep(60);
  }
  assert.equal(tab.last("state")!.problem, "Not translated. Say it again");
  assert.equal(tab.last("translate")!.on, true);
  assert.equal(tab.of("voice").every((m) => m.id.startsWith("greet-")), true);
});
