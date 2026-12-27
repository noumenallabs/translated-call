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
  await until(() => worker.count("call.start"), "both sides open");
  await until(() => server.opened() >= before + 2, "both sides open on the server");
  return { worker, tab };
}

it("opens both sides at once when switched on", async () => {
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
  await until(() => worker.count("call.start"), "open");
  assert.deepEqual(worker.types(), ["call.start"]);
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
});

it("plays each side's words to the other side only", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
  server.hears("stylist", "The price is ₹18,500.");
  await until(() => tab.of("voice").some((m) => m.to === "customer" && m.last), "to customer");
  assert.equal(tab.of("voice").some((m) => m.to === "owner"), false);
  server.hears("shopper", "नमस्ते जी, आवाज़ आ रही है?");
  await until(() => tab.of("voice").some((m) => m.to === "owner" && m.last), "to owner");
});

it("sends nothing once switched off, and starts again when switched on", async () => {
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
  assert.equal(worker.types().at(-1), "call.start");
  assert.equal(tab.last("translate")!.on, true);
});

it("starts a new session for another language on either side", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  const sessions = () => worker.sent.filter((m) => m.type === "call.start").map((m) => `${m.pair.shopper}-${m.pair.stylist}`);

  tab.send({ type: "set", ownerLang: "te" });
  await until(() => sessions().length === 2, "new session");
  await until(() => worker.count("call.start") === 2, "open again");

  tab.send({ type: "set", customerLang: "ta" });
  await until(() => worker.count("call.start") === 3, "Tamil greeting");

  tab.send({ type: "set", customerLang: "hi" });
  await until(() => worker.count("call.start") === 4, "back to Hindi");
  assert.deepEqual(sessions(), ["hi-en", "hi-te", "ta-te", "hi-te"]);
  assert.deepEqual(worker.storage.local, { customerLang: "hi", ownerLang: "te", voice: "female", words: true });

  tab.send({ type: "set", customerLang: "klingon" });
  await sleep(50);
  assert.equal(sessions().length, 4);
});

it("starts a new session for another voice, and keeps the choice", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  const voices = () => worker.sent.filter((m) => m.type === "call.start").map((m) => m.stylistGender);

  tab.send({ type: "set", voice: "male" });
  await until(() => worker.count("call.start") === 2, "open again");
  assert.deepEqual(voices(), ["female", "male"]);
  assert.equal(worker.storage.local.voice, "male");
  assert.equal(tab.last("state")!.voice, "male");

  tab.send({ type: "set", voice: "robot" });
  await sleep(50);
  assert.equal(voices().length, 2);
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
  await until(() => worker.count("call.start"), "a session once the server came back");
  await until(() => tab.last("translate")!.on, "translation back after a few steady seconds");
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

it("recovers from a short drop without giving the voice back or saving up audio", async () => {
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
  assert.equal(worker.types().at(-1), "call.start");
  assert.deepEqual(tab.last("state")!.lines.map((l: Msg) => l.heard), ["What is the price of this?"], "still on screen");
  assert.equal(tab.sinceOn("translate").some((m) => !m.on), false);
});

it("gives the voice back when the server stays away mid-call", async () => {
  const server = await startServer();
  const { tab } = await startCall(server);
  await server.stop();
  await until(() => tab.last("state")!.problem === "Translator isn't running", "problem");
  assert.equal(tab.last("translate")!.on, false);
});

it("picks the call up after Chrome restarts the worker", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  worker.kill();
  assert.deepEqual(worker.storage.session, {
    call: { id: "call-1", on: true, serverId: worker.storage.session.call.serverId },
  });
  assert.ok(worker.storage.session.call.serverId);

  const next = startWorker(server.port, worker.storage);
  const again = next.open();
  again.autoOn = false; // it was on before the restart
  again.call("connected");
  await until(() => next.count("call.start"), "picked up");
  assert.deepEqual(again.of("translate"), [{ type: "translate", on: true }], "the own voice never slips out");
  assert.equal(again.of("state").every((m) => m.call), true);

  // Another call gets its own session, and nothing about the last one is kept.
  again.call("none", null);
  await until(() => !next.storage.session.call, "forgotten");
  again.autoOn = true;
  again.call("connected", "call-2");
  await until(() => next.count("call.start") === 2, "a session for the next call");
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
  await until(() => third.count("call.start"), "on again");
  assert.equal(third.count("call.greet"), 0);
});

it("reconnects on purpose before the 55th minute, between two lines", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  await sleep(50);
  worker.after(50 * MINUTE);
  await until(() => worker.count("call.start") === 2, "new session");
  assert.equal(worker.sockets.size, 2);
  assert.equal(tab.sinceOn("translate").some((m) => !m.on), false);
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
  const server = await startServer(() => ({
    tts: {
      synthesize() {
        throw new Error("down");
      },
    },
  }));
  const { tab } = await startCall(server);
  for (const line of ["What is the price of this?", "₹18,500 is the price today."]) {
    server.hears("stylist", line);
    await sleep(80);
  }
  assert.equal(tab.last("state")!.problem, "Not translated. Say it again");
  assert.equal(tab.last("translate")!.on, true);
  server.hears("stylist", "Shall I send it to you tomorrow?");
  await until(() => tab.last("state")!.problem === "Translation isn't working", "problem");
  assert.equal(tab.last("translate")!.on, false);
});

for (const [status, says] of [[402, "Sarvam credit is used up"], [403, "Check your Sarvam key"]] as const) {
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
  assert.equal(tab.of("translate").some((m) => m.on), false);
  assert.equal(tab.last("state")!.on, false);

  tab.send({ type: "set", on: true });
  await until(() => worker.count("call.start"), "greeting once switched on");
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
  await until(() => worker.count("call.start") === 2, "its own session");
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

it("translates the customer after a worker restart, also when the server was restarted without knowing", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  worker.kill();
  const next = startWorker(server.port, worker.storage);
  const again = next.open();
  again.call("connected");
  await until(() => next.count("call.start"), "picked up");
  await sleep(50);
  server.hears("shopper", "नमस्ते जी, आवाज़ आ रही है?");
  await until(() => again.of("voice").some((m) => m.to === "owner" && m.last), "the customer's line");

  next.kill();
  delete next.storage.session.call.serverId;
  const third = startWorker(server.port, next.storage);
  const later = third.open();
  later.call("connected");
  await until(() => third.count("call.start"), "open");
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
    server.hears("stylist", `₹18,500 is the price for shop ${"ABCD"[i - 1]} today.`);
    await until(() => tab.of("tick").length === i, "alert");
    await sleep(60);
  }
  assert.equal(tab.last("state")!.problem, "Not translated. Say it again");
  assert.equal(tab.last("translate")!.on, true);
  assert.equal(tab.of("voice").length, 0);
});

it("shows the last four lines of the call, says which were not spoken, and forgets them after it", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  for (const [i, line] of ["What is the price of this?", "Do you like this blue one with the border?"].entries()) {
    server.hears("stylist", line);
    await until(() => tab.last("state")!.lines.length === i + 1, "the line");
  }
  assert.deepEqual(tab.last("state")!.lines.map((l: Msg) => [l.who, l.heard, l.said.length > 0, l.lost]), [
    ["me", "What is the price of this?", true, false], ["me", "Do you like this blue one with the border?", true, false],
  ]);
  tab.call("none", null);
  await until(() => !tab.last("state")!.call, "the end");
  assert.deepEqual([tab.last("state")!.lines, JSON.stringify(worker.storage).includes("blue one")], [[], false]);
});

it("asks which price was meant, and says nothing before the answer", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  const asked = async () => until(() => tab.last("state")!.ask, "the question");
  server.hears("stylist", "I can give it for eighteen five.");
  const ask = await asked();
  assert.deepEqual([ask.heard, ask.options], ["I can give it for eighteen five.", [18500]]);
  assert.equal(tab.of("voice").length, 0);
  // Only an answer to the question on screen, with one of its prices, goes on.
  tab.send({ type: "price", id: "another", value: 18500 });
  tab.send({ type: "price", id: ask.id, value: "18500" });
  await sleep(30);
  assert.equal(worker.count("price.answer"), 0);
  tab.send({ type: "price", id: ask.id, value: 18500 });
  await until(() => !tab.last("state")!.ask, "the question to go");
  await until(() => tab.last("state")!.lines.at(-1)?.heard.includes("₹18,500"), "the line with the price");

  server.hears("stylist", "I can give it for eighteen five.");
  const again = await asked();
  tab.say("customer"); // still there
  tab.send({ type: "price", id: again.id, value: null });
  await until(() => tab.last("state")!.problem === "Not said. Say the price again", "what to do");
  assert.equal(tab.last("state")!.lines.at(-1).lost, true);
});

it("says to use a headset when the microphone hears the speaker, and remembers whether the words show", async () => {
  const server = await startServer();
  const { worker, tab } = await startCall(server);
  tab.send({ type: "mic-echo", echo: true });
  await until(() => tab.last("state")!.problem === "Use a headset: your mic hears the speaker", "the advice");
  assert.equal(tab.last("translate")!.on, true);
  tab.send({ type: "mic-echo", echo: false });
  await until(() => tab.last("state")!.problem === null, "it to go");
  tab.send({ type: "set", words: false });
  await until(() => tab.last("state")!.words === false, "the words hidden");
  assert.equal(worker.storage.local.words, false);
});
