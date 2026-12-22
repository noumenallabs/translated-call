import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import WebSocket from "ws";
import { loadConfig } from "../src/config.ts";
import { createGatewayServer, type GatewayServerHandle } from "../src/server.ts";
import type { ServerEvent } from "../src/session.ts";

let handle: GatewayServerHandle;
let baseUrl: string;
let wsUrl: string;
let metricsDir: string;
let sessionToken: string;

const TEST_TOKEN = "test-store-link-token-xyz";
const TEST_PIN = "654321";

function openWs(
  url: string,
  headers?: Record<string, string>,
): Promise<{ ws: WebSocket; events: ServerEvent[] }> {
  return new Promise((resolve, reject) => {
    const events: ServerEvent[] = [];
    const ws = new WebSocket(url, { headers });
    ws.on("message", (data) => {
      events.push(JSON.parse(data.toString("utf8")) as ServerEvent);
    });
    ws.once("open", () => resolve({ ws, events }));
    ws.once("error", (err) => reject(err));
  });
}

function waitForEvent(
  events: ServerEvent[],
  predicate: (e: ServerEvent) => boolean,
  label = "event",
  timeoutMs = 3000,
): Promise<ServerEvent> {
  return new Promise((resolve, reject) => {
    const existing = events.find(predicate);
    if (existing) {
      resolve(existing);
      return;
    }
    const start = Date.now();
    const interval = setInterval(() => {
      const found = events.find(predicate);
      if (found) {
        clearInterval(interval);
        resolve(found);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(interval);
        reject(new Error(`Timed out waiting for WebSocket event: ${label}`));
      }
    }, 10);
  });
}

describe("Gateway HTTP + WebSocket server", () => {
  before(async () => {
    metricsDir = mkdtempSync(join(tmpdir(), "tc-srv-metrics-"));
    const config = loadConfig({
      PORT: "0",
      MOCK_MODE: "1",
      STORE_CONFIG: "config/store.example.json",
      STORE_LINK_TOKEN: TEST_TOKEN,
      STORE_PIN: TEST_PIN,
      METRICS_DIR: metricsDir,
    });
    handle = createGatewayServer({ config });
    const { port } = await handle.start();
    baseUrl = `http://127.0.0.1:${port}`;
    wsUrl = `ws://127.0.0.1:${port}/ws`;
  });

  after(async () => {
    await handle.close();
    rmSync(metricsDir, { recursive: true, force: true });
  });

  it("serves /api/health without authentication", async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; mockMode: boolean; version: string };
    assert.equal(body.ok, true);
    assert.equal(body.mockMode, true);
    assert.equal(typeof body.version, "string");
  });

  it("protects /api/store, /api/self-test/ping, /api/metrics when unauthenticated", async () => {
    assert.equal((await fetch(`${baseUrl}/api/store`)).status, 401);
    assert.equal(
      (await fetch(`${baseUrl}/api/self-test/ping`, { method: "POST" })).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/metrics`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        })
      ).status,
      401,
    );
  });

  it("rejects invalid /api/auth credentials and accepts valid token+PIN with HttpOnly cookie", async () => {
    const badRes = await fetch(`${baseUrl}/api/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: TEST_TOKEN, pin: "000000" }),
    });
    assert.equal(badRes.status, 401);

    const goodRes = await fetch(`${baseUrl}/api/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: TEST_TOKEN, pin: TEST_PIN }),
    });
    assert.equal(goodRes.status, 200);
    const setCookie = goodRes.headers.get("set-cookie") ?? "";
    assert.ok(setCookie.includes("tc_session="));
    assert.ok(setCookie.includes("HttpOnly"));
    assert.ok(setCookie.includes("SameSite=Strict"));

    const body = (await goodRes.json()) as {
      ok: boolean;
      sessionToken: string;
      mockMode: boolean;
    };
    assert.equal(body.ok, true);
    assert.equal(body.mockMode, true);
    assert.ok(body.sessionToken.length >= 32);
    sessionToken = body.sessionToken;
  });

  it("returns public store config without secrets and pings TTS", async () => {
    const storeRes = await fetch(`${baseUrl}/api/store`, {
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    assert.equal(storeRes.status, 200);
    const storeJson = (await storeRes.json()) as Record<string, unknown>;
    assert.deepEqual(storeJson.products, []);
    assert.equal("name" in storeJson, false, "no store branding");
    const languages = storeJson.languages as Record<"owner" | "customer", Array<Record<string, string>>>;
    assert.deepEqual(languages.owner.map((l) => l.name), ["English", "Telugu"]);
    assert.deepEqual(languages.customer.map((l) => l.name), [
      "Hindi", "Tamil", "Kannada", "Malayalam", "Marathi", "Bengali", "Gujarati", "Punjabi", "Odia",
    ]);
    assert.ok(languages.customer.every((l) => l.greeting && l.thankYou));
    assert.equal("storePin" in storeJson, false);
    assert.equal("storeLinkToken" in storeJson, false);
    assert.equal("sarvamApiKey" in storeJson, false);
    assert.equal(JSON.stringify(storeJson).includes(TEST_PIN), false);
    assert.equal(JSON.stringify(storeJson).includes(TEST_TOKEN), false);

    const pingRes = await fetch(`${baseUrl}/api/self-test/ping`, {
      method: "POST",
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    assert.equal(pingRes.status, 200);
    const pingJson = (await pingRes.json()) as { ok: boolean; rttMs: number; mockMode: boolean };
    assert.equal(pingJson.ok, true);
    assert.equal(pingJson.mockMode, true);
    assert.ok(pingJson.rttMs >= 0);
  });

  it("rejects unknown PII fields on POST /api/metrics", async () => {
    const res = await fetch(`${baseUrl}/api/metrics`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${sessionToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "call",
        callId: "api-call-1",
        storeId: "store-1",
        startMs: 1000,
        endMs: 5000,
        pair: "ta-en",
        turns: 2,
        p50DelayMs: 600,
        p95DelayMs: 900,
        numberFlags: 0,
        failedTurns: 0,
        loopDrops: 0,
        shopperName: "SHOULD_BE_STRIPPED",
        transcript: "RAW_TRANSCRIPT_MUST_BE_STRIPPED",
      }),
    });
    assert.equal(res.status, 200);
    const raw = readFileSync(join(metricsDir, "metrics.jsonl"), "utf8");
    assert.ok(raw.includes("api-call-1"));
    assert.equal(raw.includes("SHOULD_BE_STRIPPED"), false);
    assert.equal(raw.includes("RAW_TRANSCRIPT_MUST_BE_STRIPPED"), false);
  });

  it("blocks path traversal on static files", async () => {
    const res = await fetch(`${baseUrl}/..%2fpackage.json`);
    assert.ok(res.status === 403 || res.status === 404);
  });

  it("rejects unauthenticated WebSocket upgrades on /ws", async () => {
    await assert.rejects(
      () => openWs(wsUrl),
      (err: Error) => /401/.test(err.message),
    );
  });

  it("runs full mock call flow over authenticated WebSocket /ws", async () => {
    const { ws, events } = await openWs(
      `${wsUrl}?session=${encodeURIComponent(sessionToken)}`,
    );

    try {
      const ready = await waitForEvent(
        events,
        (e) => e.type === "session.ready",
        "session.ready",
      );
      assert.equal(ready.type, "session.ready");
      assert.equal(ready.mockMode, true);

      ws.send(JSON.stringify({ type: "ping", ts: 1234 }));
      const pong = await waitForEvent(events, (e) => e.type === "pong", "pong");
      assert.equal(pong.type, "pong");
      assert.equal(pong.ts, 1234);

      ws.send(JSON.stringify({
        type: "call.start",
        shopperName: "சுனிதா",
        pair: { shopper: "ta", stylist: "te" },
      }));
      ws.send(JSON.stringify({ type: "call.greet" }));
      await waitForEvent(
        events,
        (e) => e.type === "tts.audio" && e.isGreeting === true && e.isFinal === true,
        "greeting tts.audio final",
      );

      // Shopper speaks BEFORE greeting_done -> held/blocked
      ws.send(
        JSON.stringify({
          type: "demo.inject",
          direction: "shopper",
          text: "இதன் விலை என்ன?",
        }),
      );
      await waitForEvent(
        events,
        (e) => e.type === "notice" && e.code === "greeting_gate_blocked",
        "greeting_gate_blocked",
      );

      ws.send(JSON.stringify({ type: "call.greeting_done" }));
      await waitForEvent(
        events,
        (e) => e.type === "state" && e.shopperOpen === true,
        "state shopperOpen=true",
      );

      // Owner says a price in Telugu
      ws.send(
        JSON.stringify({
          type: "demo.inject",
          direction: "stylist",
          text: "దీని ధర ₹18,500.",
        }),
      );
      await waitForEvent(
        events,
        (e) => e.type === "chime" && e.reason === "stylist_turn_end",
        "chime stylist_turn_end",
      );
      const stylistTurn = await waitForEvent(
        events,
        (e) => e.type === "turn.final" && e.direction === "stylist",
        "turn.final stylist",
      );
      assert.equal(stylistTurn.type, "turn.final");
      assert.equal(stylistTurn.displayText, "இதன் விலை ₹18,500.");
      assert.deepEqual([stylistTurn.srcLang, stylistTurn.dstLang], ["te", "ta"]);

      await waitForEvent(
        events,
        (e) =>
          e.type === "tts.audio" &&
          e.direction === "shopper" &&
          !e.isGreeting &&
          e.isFinal === true,
        "stylist translated tts.audio final",
      );

      // Shopper says "மறுபடியும் சொல்லுங்க" -> replayed without translating
      ws.send(
        JSON.stringify({
          type: "demo.inject",
          direction: "shopper",
          text: "மறுபடியும் சொல்லுங்க",
        }),
      );
      await waitForEvent(
        events,
        (e) => e.type === "chime" && e.reason === "say_again",
        "chime say_again",
      );
      await waitForEvent(
        events,
        (e) => e.type === "tts.audio" && e.isRepeat === true,
        "tts.audio repeat",
      );

      ws.send(JSON.stringify({ type: "call.end" }));
      const summary = await waitForEvent(
        events,
        (e) => e.type === "call.summary",
        "call.summary",
      );
      assert.equal(summary.type, "call.summary");
      assert.ok(summary.thankYouText.includes("சுனிதா"));
      assert.equal(summary.metrics.type, "call");
      assert.equal(summary.metricsSaved, true);

      const jsonl = readFileSync(join(metricsDir, "metrics.jsonl"), "utf8");
      assert.equal(jsonl.includes("சுனிதா"), false);
      assert.equal(jsonl.includes("₹18,500"), false);

      // Re-posting the same callId via /api/metrics must be deduplicated
      const dupRes = await fetch(`${baseUrl}/api/metrics`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify(summary.metrics),
      });
      assert.equal(dupRes.status, 200);
      const dupBody = (await dupRes.json()) as { ok: boolean; saved: boolean; duplicate?: boolean };
      assert.equal(dupBody.duplicate, true);
      const callLines = readFileSync(join(metricsDir, "metrics.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { type: string; callId: string })
        .filter((r) => r.type === "call" && r.callId === summary.metrics.callId);
      assert.equal(callLines.length, 1);
    } finally {
      ws.close();
    }
  });

  it("enforces minimum 32-character STORE_LINK_TOKEN outside MOCK_MODE", () => {
    assert.throws(
      () =>
        loadConfig({
          PORT: "0",
          MOCK_MODE: "0",
          STORE_CONFIG: "config/store.example.json",
          STORE_LINK_TOKEN: "too-short-token",
          STORE_PIN: "654321",
        }),
      /32 characters/,
    );
  });

  it("rate-limits repeated failed /api/auth attempts even when X-Forwarded-For is spoofed", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${baseUrl}/api/auth`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Rotating spoofed header must not bypass limit when TRUST_PROXY / K_SERVICE is unset
          "X-Forwarded-For": `198.51.100.${i + 1}`,
        },
        body: JSON.stringify({ token: TEST_TOKEN, pin: "000000" }),
      });
      assert.equal(res.status, 401);
    }
    const blocked = await fetch(`${baseUrl}/api/auth`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "198.51.100.250",
      },
      body: JSON.stringify({ token: TEST_TOKEN, pin: TEST_PIN }),
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
  });
});

