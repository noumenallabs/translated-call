import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import WebSocket from "ws";
import { loadConfig } from "../src/config.ts";
import { createMockVendors } from "../src/vendors/mock.ts";
import { createTranslator } from "../src/vendors/translator.ts";
import { createGatewayServer, EXTENSION_ORIGIN, whyPortIsTaken, type GatewayServerHandle } from "../src/server.ts";
import type { ServerEvent } from "../src/session.ts";

let handle: GatewayServerHandle;
let port: number;
let metricsDir: string;

function openWs(
  headers: Record<string, string> = { Origin: EXTENSION_ORIGIN },
  path = "/ws",
): Promise<{ ws: WebSocket; events: ServerEvent[] }> {
  return new Promise((resolve, reject) => {
    const events: ServerEvent[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    ws.on("message", (data) => events.push(JSON.parse(data.toString("utf8")) as ServerEvent));
    ws.once("open", () => resolve({ ws, events }));
    ws.once("error", reject);
  });
}

async function waitForEvent(
  events: ServerEvent[],
  predicate: (e: ServerEvent) => boolean,
  label: string,
): Promise<ServerEvent> {
  for (const start = Date.now(); Date.now() - start < 3000; ) {
    const found = events.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("server on the owner's computer", () => {
  before(async () => {
    metricsDir = mkdtempSync(join(tmpdir(), "tc-srv-metrics-"));
    handle = createGatewayServer({ config: loadConfig({ PORT: "0", MOCK_MODE: "1", METRICS_DIR: metricsDir }) });
    ({ port } = await handle.start());
  });

  after(async () => {
    await handle.close();
    rmSync(metricsDir, { recursive: true, force: true });
  });

  it("has no website, only one line saying that it runs", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "Call translation is running.\n");
    for (const path of ["/index.html", "/s/demo", "/api/store", "/..%2fpackage.json"]) {
      assert.equal((await fetch(`http://127.0.0.1:${port}${path}`)).status, 404, path);
    }
  });

  it("says who has the port when it can't start", async () => {
    assert.match(await whyPortIsTaken(port), /already running/);
    const other = createServer((_req, res) => res.end("<h1>Something else</h1>"));
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    assert.match(await whyPortIsTaken((other.address() as AddressInfo).port), /Another program/);
    other.close();
  });

  it("starts from a linked folder too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-link-"));
    try {
      symlinkSync(process.cwd(), join(dir, "app"), "junction");
      // The port is taken, so it says that and ends. Before, it ended and said nothing.
      const env = { ...process.env, MOCK_MODE: "1", PORT: String(port), METRICS_DIR: "" };
      const said = await new Promise<string>((resolve) => {
        execFile(process.execPath, [join(dir, "app", "src", "server.ts")], { env, timeout: 15_000 }, (_error, _out, err) => resolve(err));
      });
      assert.match(said, /already running/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps WhatsApp's id for the call out of the technical log", async () => {
    const { ws } = await openWs();
    ws.send(JSON.stringify({ type: "client.debug", stats: { call: { id: "SECRET-ID", state: "connected", peer: { id: "919800000001@c.us", name: "Asha" } } } }));
    const file = join(metricsDir, "debug.jsonl");
    for (let i = 0; i < 100 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 10));
    const log = readFileSync(file, "utf8");
    assert.match(log, /"state":"connected"/);
    assert.doesNotMatch(log, /SECRET-ID|919800000001|Asha|peer/);
    ws.close();
  });

  it("listens on this computer only", () => {
    assert.equal((handle.server.address() as AddressInfo).address, "127.0.0.1");
  });

  it("starts with only a Sarvam key set", () => {
    assert.equal(loadConfig({ SARVAM_API_KEY: "key" }).mockMode, false);
    assert.throws(() => createGatewayServer({ config: loadConfig({}) }), /SARVAM_API_KEY or GEMINI_API_KEY/);
    createGatewayServer({ config: loadConfig({ GEMINI_API_KEY: "key" }) });
  });

  it("accepts only our extension, without a proxy in between", async () => {
    const refused: Array<Record<string, string>> = [
      {},
      { Origin: "null" },
      { Origin: "https://web.whatsapp.com" },
      { Origin: "https://evil.example" },
      { Origin: `http://127.0.0.1:${port}` },
      { Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      { Origin: `${EXTENSION_ORIGIN}.evil.example` },
      { Origin: EXTENSION_ORIGIN, "X-Forwarded-For": "203.0.113.9" },
      { Origin: EXTENSION_ORIGIN, Forwarded: "for=203.0.113.9" },
    ];
    for (const headers of refused) {
      await assert.rejects(openWs(headers), /403/, JSON.stringify(headers));
    }
    await assert.rejects(openWs(undefined, "/other"), /404/);
    const { ws } = await openWs();
    ws.close();
  });

  it("knows the extension by the id that the manifest's key gives it", () => {
    const { key } = JSON.parse(readFileSync("extension/manifest.json", "utf8")) as { key: string };
    const hex = createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 32);
    const id = [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
    assert.equal(EXTENSION_ORIGIN, `chrome-extension://${id}`);
  });

  it("runs a whole call", async () => {
    const { ws, events } = await openWs();
    const send = (m: object) => ws.send(JSON.stringify(m));
    try {
      await waitForEvent(events, (e) => e.type === "session.ready" && e.mockMode, "session.ready");
      send({ type: "ping", ts: 1234 });
      await waitForEvent(events, (e) => e.type === "pong" && e.ts === 1234, "pong");

      send({ type: "call.start", shopperName: "சுனிதா", pair: { shopper: "ta", stylist: "te" } });
      send({ type: "call.greet" });
      await waitForEvent(events, (e) => e.type === "tts.audio" && e.isGreeting === true && e.isFinal, "greeting");

      // The customer speaks before the greeting is over: held back
      send({ type: "demo.inject", direction: "shopper", text: "இதன் விலை என்ன?" });
      await waitForEvent(events, (e) => e.type === "notice" && e.code === "greeting_gate_blocked", "gate");
      send({ type: "call.greeting_done" });
      await waitForEvent(events, (e) => e.type === "state" && e.shopperOpen, "shopperOpen");

      send({ type: "demo.inject", direction: "stylist", text: "దీని ధర ₹18,500." });
      const turn = await waitForEvent(events, (e) => e.type === "turn.final" && e.direction === "stylist", "turn");
      assert.ok(turn.type === "turn.final");
      assert.equal(turn.displayText, "இதன் விலை ₹18,500.");
      assert.deepEqual([turn.srcLang, turn.dstLang], ["te", "ta"]);
      await waitForEvent(
        events,
        (e) => e.type === "tts.audio" && e.direction === "shopper" && !e.isGreeting && e.isFinal,
        "translated voice",
      );

      send({ type: "call.repeat" });
      await waitForEvent(events, (e) => e.type === "tts.audio" && e.isRepeat === true, "repeat");

      send({ type: "call.end" });
      const summary = await waitForEvent(events, (e) => e.type === "call.summary", "call.summary");
      assert.ok(summary.type === "call.summary" && summary.metricsSaved);
      const stats = readFileSync(join(metricsDir, "metrics.jsonl"), "utf8");
      assert.ok(stats.includes(summary.metrics.callId));
      assert.equal(/சுனிதா|18,500/.test(stats), false);
    } finally {
      ws.close();
    }
  });

  it("logs what was heard and spoken as counts, without the words", async () => {
    const mock = createMockVendors();
    const own = createGatewayServer({
      config: loadConfig({ PORT: "0", MOCK_MODE: "1", METRICS_DIR: metricsDir }),
      vendors: { stt: mock.stt, tts: mock.tts, translator: createTranslator({ primary: mock.primaryTranslator }) },
    });
    const shared = port;
    ({ port } = await own.start());
    const { ws, events } = await openWs();
    const send = (m: object) => ws.send(JSON.stringify(m));
    try {
      send({ type: "call.start", pair: { shopper: "ta", stylist: "te" } });
      send({ type: "call.greeting_done" });
      send({ type: "ping" }); // the call is under way once this is answered
      await waitForEvent(events, (e) => e.type === "pong", "pong");
      mock.inject("stylist", "దీని ధర ₹18,500 మాత్రమే అండి");
      await waitForEvent(events, (e) => e.type === "tts.audio" && e.direction === "shopper" && e.isFinal, "voice");
      send({ type: "client.debug", stats: {} });
      let line = "";
      for (let i = 0; i < 100 && !line; i++) {
        await new Promise((r) => setTimeout(r, 10));
        line = existsSync(join(metricsDir, "debug.jsonl")) ? readFileSync(join(metricsDir, "debug.jsonl"), "utf8") : "";
      }
      const { stylist } = JSON.parse(line.trim().split("\n").at(-1)!).server.heard;
      assert.equal(stylist.finals, 1);
      assert.ok(stylist.chars > 0 && stylist.saidChars > 0 && stylist.voiceMs > 0, JSON.stringify(stylist));
      assert.equal(/ధర|18,500/.test(line), false);
    } finally {
      ws.close();
      await own.close();
      port = shared;
    }
  });
});

describe("server that translates on this computer", () => {
  it("says so, and answers how the computer is doing", async () => {
    const mock = createMockVendors();
    const report = { memory: { used: 1, total: 2 }, cpu: 3, disk: { used: 4, free: 5 }, downloads: [], lineMs: null, slow: false };
    handle = createGatewayServer({
      config: loadConfig({ PORT: "0", MOCK_MODE: "1" }),
      vendors: { stt: mock.stt, tts: mock.tts, translator: createTranslator({ primary: mock.primaryTranslator }), computer: () => report },
    });
    ({ port } = await handle.start());
    const { ws, events } = await openWs();
    try {
      const ready = await waitForEvent(events, (e) => e.type === "session.ready", "session.ready");
      assert.equal(ready.type === "session.ready" && ready.local, true);
      ws.send(JSON.stringify({ type: "computer.status" }));
      const status = await waitForEvent(events, (e) => e.type === "computer.status", "computer.status");
      assert.deepEqual(status, { type: "computer.status", ...report });
    } finally {
      ws.close();
      await handle.close();
    }
  });
});
