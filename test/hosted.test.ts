// The hosted server: who gets in, and clients kept apart. Mock voices, real sockets.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import WebSocket from "ws";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { appendUsage, findKey, newKey, readAccess, usageFile, writeAccess, type AccessFile } from "../src/hosted/access.ts";
import { createGate } from "../src/hosted/gate.ts";
import { createGatewayServer, EXTENSION_ORIGIN, type GatewayServerHandle } from "../src/server.ts";
import { createMockVendors } from "../src/vendors/mock.ts";
import { createTranslator } from "../src/vendors/translator.ts";

type Msg = Record<string, any>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(get: () => T, label: string): Promise<NonNullable<T>> {
  for (const start = Date.now(); Date.now() - start < 3000; await sleep(5)) {
    const value = get();
    if (value) return value;
  }
  throw new Error(`Timed out waiting for ${label}`);
}

let dir: string;
let accessFile: string;
let handle: GatewayServerHandle;
let gate: ReturnType<typeof createGate>;
let port: number;
const keys: Record<string, string> = {};
/** The configuration each admitted connection was given. */
const made: AppConfig[] = [];
const logged: Msg[] = [];
const sockets: WebSocket[] = [];

function mockVendors(config: AppConfig) {
  made.push(config);
  const mock = createMockVendors();
  return {
    stt: mock.stt,
    tts: mock.tts,
    translator: createTranslator({ primary: mock.primaryTranslator, fallback: mock.fallbackTranslator, timeoutMs: 2000, storeWords: [] }),
  };
}

/** Three clients: "asha" on our Sarvam key, "bina" on her own, "chitra" whose own key is missing. */
function freshAccess(): AccessFile {
  const data: AccessFile = {
    clients: [
      { id: "asha", name: "Asha Sarees", keys: [] },
      { id: "bina", name: "Bina Textiles", sarvamKeyEnv: "SARVAM_KEY_BINA", storeWords: ["zari"], keys: [] },
      { id: "chitra", name: "Chitra", sarvamKeyEnv: "SARVAM_KEY_CHITRA", keys: [] },
    ],
  };
  for (const client of data.clients) keys[client.id] = newKey(client, "shop laptop").key;
  return data;
}

function connect(key: string | null, origin = EXTENSION_ORIGIN) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: origin, "x-forwarded-for": "203.0.113.9" } });
  sockets.push(ws);
  const got: Msg[] = [];
  const state = { code: 0, error: "" };
  ws.on("message", (data) => got.push(JSON.parse(data.toString("utf8"))));
  ws.on("close", (code) => (state.code = code));
  ws.on("error", (err) => (state.error = err.message));
  if (key !== null) ws.once("open", () => ws.send(JSON.stringify({ type: "auth", key, version: "1.0.0" })));
  const send = (m: Msg) => ws.send(JSON.stringify(m));
  const find = (type: string) => until(() => got.find((m) => m.type === type), type);
  const closed = () => until(() => state.code, "close");
  return { ws, got, state, send, find, closed };
}

const refusal = async (c: ReturnType<typeof connect>) => (await c.find("auth.refused")).reason;

describe("hosted server", () => {
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "tc-hosted-"));
    accessFile = join(dir, "access.json");
    writeAccess(accessFile, freshAccess());
    const config = loadConfig({ PORT: "0", SARVAM_API_KEY: "our-key", GEMINI_API_KEY: "our-gemini", METRICS_DIR: dir });
    gate = createGate({
      config, accessFile, env: { SARVAM_KEY_BINA: "binas-key" }, vendorsFor: mockVendors,
      log: (e) => logged.push(e), authMs: 300, recheckMs: 50, minVersion: "1.0.0",
    });
    handle = createGatewayServer({ config, hosted: { admit: gate.admit, host: "127.0.0.1", origins: [EXTENSION_ORIGIN] } });
    ({ port } = await handle.start());
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    writeAccess(accessFile, freshAccess());
    made.length = 0;
    await sleep(30);
  });

  after(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("lets in a good key, through the host's proxy", async () => {
    const c = connect(keys.asha);
    assert.equal((await c.find("session.ready")).storeId, "asha");
  });

  it("turns away a wrong key, a web page, silence and audio sent before the key", async () => {
    assert.equal(await refusal(connect("tc_wrong")), "bad_key");
    const page = connect(keys.asha, "https://evil.example");
    await until(() => page.state.error, "403");
    assert.match(page.state.error, /403/);
    const silent = connect(null);
    assert.equal(await silent.closed(), 4008);
    const early = connect(null);
    early.ws.once("open", () => early.send({ type: "call.start" }));
    assert.equal(await refusal(early), "bad_key");
    assert.equal(made.length, 0, "no translation services were made for any of them");
  });

  it("gives each client their own Sarvam key and words, and never ours in place of a missing one", async () => {
    await connect(keys.asha).find("session.ready");
    await connect(keys.bina).find("session.ready");
    assert.deepEqual(made.map((c) => c.sarvamApiKey), ["our-key", "binas-key"]);
    assert.deepEqual(made.map((c) => c.store.storeWords), [[], ["zari"]]);
    assert.deepEqual(made.map((c) => c.geminiLive), [undefined, undefined], "Gemini only for clients who have it");
    assert.equal(await refusal(connect(keys.chitra)), "not_set_up");
  });

  it("ends a running call when the key is revoked or the client's time is over", async () => {
    for (const [change, reason] of [["revoke", "bad_key"], ["end", "access_ended"]] as const) {
      const c = connect(keys.asha);
      await c.find("session.ready");
      const data = readAccess(accessFile);
      if (change === "revoke") data.clients[0].keys[0].revoked = true;
      else data.clients[0].endsOn = "2020-01-01";
      writeAccess(accessFile, data);
      assert.equal(await refusal(c), reason);
      assert.equal(await refusal(connect(keys.asha)), reason);
      writeAccess(accessFile, freshAccess());
    }
  });

  it("keeps one call per key: the newer connection wins", async () => {
    const first = connect(keys.asha);
    await first.find("session.ready");
    const second = connect(keys.asha);
    await second.find("session.ready");
    assert.equal(await refusal(first), "in_use");
    const other = connect(keys.bina);
    await other.find("session.ready");
    await sleep(100);
    assert.equal(second.ws.readyState, WebSocket.OPEN);
  });

  it("does not let one client continue another's call", async () => {
    const asha = connect(keys.asha);
    await asha.find("session.ready");
    asha.send({ type: "call.start" });
    const id = (await until(() => asha.got.find((m) => m.type === "state" && m.callId), "call id")).callId;
    const seat = await gate.admit(fakeSocket(keys.bina));
    const passed = seat!.allow!({ type: "call.start", parentCallId: id }) as Msg;
    assert.equal(passed.parentCallId, undefined);
    assert.equal(seat!.allow!({ type: "call.greet" }), null);
  });

  it("drops duplicate audio across socket replacement without comparing speech", async () => {
    const start = { type: "call.start", audioStreamId: "6f573215-f86d-456f-b331-a65c27f31965" } as const;
    const frame = { type: "audio.chunk", direction: "stylist", seq: 1, sampleRate: 16000, pcmBase64: "AAA=" } as const;
    const first = (await gate.admit(fakeSocket(keys.asha)))!;
    first.allow!(start);
    assert.ok(first.allow!(frame));
    const second = (await gate.admit(fakeSocket(keys.asha)))!;
    second.allow!(start);
    assert.equal(second.allow!(frame), null);
    assert.equal(first.allow!({ ...frame, seq: 2 }), null);
    assert.ok(second.allow!({ ...frame, seq: 2 }));
    const other = (await gate.admit(fakeSocket(keys.bina)))!;
    other.allow!(start);
    assert.ok(other.allow!(frame));
  });

  it("closes a connection that sends audio far faster than speech", async () => {
    const c = connect(keys.asha);
    await c.find("session.ready");
    c.send({ type: "call.start" });
    const second = Buffer.alloc(32_000).toString("base64");
    for (let i = 0; i < 40; i++) c.send({ type: "audio.chunk", direction: "stylist", seq: i, sampleRate: 16000, pcmBase64: second });
    assert.equal(await c.closed(), 1008);
  });

  it("takes nothing from a connection it has ended, and saves up no audio while idle", async () => {
    const seat = (await gate.admit(fakeSocket(keys.asha)))!;
    const chunk = (seconds: number) => ({ type: "audio.chunk", direction: "stylist", seq: 0, sampleRate: 16000, pcmBase64: Buffer.alloc(32_000 * seconds).toString("base64") }) as const;
    await sleep(6000);
    assert.equal(seat.allow!(chunk(20)), null, "idle time does not add to the 15 s spare");
    assert.equal(seat.allow!(chunk(1)), null, "nothing gets through once the connection is ended");
    assert.equal(seat.allow!({ type: "call.start" }), null);
  });

  it("records each client's time, and no more than that", async () => {
    const c = connect(keys.bina);
    await c.find("session.ready");
    const before = logged.length;
    const active = () => logged.slice(before).filter(e => e.event === "usage" && e.client === "bina");
    await sleep(550);
    gate.flush();
    assert.equal(active().length, 0, "idle connections are free");
    c.send({ type: "call.start" });
    await until(() => c.got.some(m => m.type === "state" && m.callActive), "active");
    await sleep(40);
    c.send({ type: "call.pause", paused: true });
    await until(() => active().length === 1, "pause flush");
    gate.flush();
    assert.equal(active().length, 1);
    c.send({ type: "call.pause", paused: false });
    await until(() => c.got.filter(m => m.type === "state" && m.callActive).at(-1)?.paused === false, "resume");
    await sleep(40);
    c.send({ type: "call.end" });
    await c.find("call.summary");
    gate.flush();
    assert.equal(active().length, 2);
    assert.ok(active().every(e => e.seconds > 0));
    c.ws.close();
    const line = await until(() => existsSync(usageFile(dir)) && readFileSync(usageFile(dir), "utf8").split("\n").find((l) => l.includes("bina")), "usage");
    assert.deepEqual(Object.keys(JSON.parse(line as string)), ["client", "key", "start", "seconds"]);
    assert.ok(!JSON.stringify(logged).includes("tc_") && !JSON.stringify(logged).includes("binas-key"), "no keys in the logs");
  });
});

/** A connection that has just sent its key, for asking the gate directly. */
function fakeSocket(key: string): any {
  const listeners: Record<string, (data: Buffer) => void> = {};
  setTimeout(() => listeners.message?.(Buffer.from(JSON.stringify({ type: "auth", key, version: "1.0.0" }))));
  return { OPEN: 1, readyState: 1, on: (n: string, f: any) => (listeners[n] = f), once: () => {}, off: () => {}, send: () => {}, close: () => {} };
}

describe("access file", () => {
  it("is managed from the command line, and holds no key", () => {
    const folder = mkdtempSync(join(tmpdir(), "tc-access-"));
    const file = join(folder, "access.json");
    const run = (...args: string[]) =>
      execFileSync(process.execPath, ["scripts/access.ts", ...args], { env: { ...process.env, ACCESS_FILE: file, METRICS_DIR: folder }, encoding: "utf8" });
    try {
      run("add", "asha", "Asha Sarees", "--ends", "2027-01-31");
      const key = run("key", "asha", "shop laptop").match(/tc_\S+/)![0];
      assert.ok(!readFileSync(file, "utf8").includes(key));
      assert.equal(findKey(readAccess(file), key, Date.parse("2027-01-31T18:00:00Z")).ok, true, "the last day in India");
      assert.deepEqual(findKey(readAccess(file), key, Date.parse("2027-01-31T19:00:00Z")), { ok: false, reason: "access_ended" });
      run("revoke", "asha", readAccess(file).clients[0].keys[0].id);
      assert.deepEqual(findKey(readAccess(file), key, 0), { ok: false, reason: "bad_key" });
      appendUsage(folder, { client: "asha", key: "seat", start: "2027-01-31T23:59:59.750Z", seconds: 60.25 });
      assert.match(run("usage", "2027-01"), /asha  1/);
      assert.match(run("usage", "2027-02"), /asha  1/);
      run("remove", "asha");
      assert.deepEqual(readAccess(file).clients, []);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
