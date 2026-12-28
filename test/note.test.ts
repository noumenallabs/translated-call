import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { pieces, spokenParts } from "../src/note.ts";
import { createGatewayServer, EXTENSION_ORIGIN, type GatewayServerHandle } from "../src/server.ts";
import { createSarvamTranscriber } from "../src/vendors/sarvam-file-stt.ts";

const sound = (seconds: number, level = 1000) => {
  const pcm = Buffer.alloc(seconds * 32_000);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(level, i);
  return pcm;
};

describe("voice messages", () => {
  let handle: GatewayServerHandle;
  let url: string;
  before(async () => {
    handle = createGatewayServer({ config: loadConfig({ PORT: "0", MOCK_MODE: "1", METRICS_DIR: "" }) });
    const { port } = await handle.start();
    url = `http://127.0.0.1:${port}/note`;
  });
  after(() => handle.close());

  const send = (body: unknown, origin = EXTENSION_ORIGIN) =>
    fetch(url, { method: "POST", headers: { Origin: origin }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const note = { direction: "stylist", from: "en", to: "ta", pcmBase64: sound(2).toString("base64") };

  it("gives the words, the translation, the way back and the voice", async () => {
    const res = await (await send({ ...note, back: true, speak: true })).json();
    assert.equal(res.ok, true);
    assert.equal(res.heard, "Yes, we have it in green.");
    assert.ok(res.said);
    assert.ok(res.back);
    assert.equal(res.audio.sampleRate, 24_000);
    assert.ok(Buffer.from(res.audio.pcmBase64, "base64").length > 1000);
  });

  it("speaks a text", async () => {
    const res = await (await send({ direction: "shopper", from: "en", to: "en", text: "Is it green?", speak: true })).json();
    assert.equal(res.said, "Is it green?");
    assert.ok(res.audio.pcmBase64);
  });

  it("takes requests from our extension only", async () => {
    assert.equal((await send(note, "https://web.whatsapp.com")).status, 403);
    assert.equal((await send("{")).status, 400);
    assert.equal((await send({ ...note, to: "xx" })).status, 400);
    assert.equal((await send({ ...note, text: "both" })).status, 400);
  });

  it("refuses a message over five minutes", async () => {
    const res = await send({ ...note, pcmBase64: sound(301).toString("base64") });
    assert.equal((await res.json()).code, "too_long");
  });

  it("cuts long sound at a quiet moment, losing none of it", () => {
    const pcm = sound(70);
    pcm.fill(0, 24 * 32_000, 25 * 32_000);
    const cut = pieces(pcm);
    assert.ok(cut.every((piece) => piece.length <= 29 * 32_000));
    assert.equal(Buffer.concat(cut).length, pcm.length);
    assert.ok(cut[0]!.length > 24 * 32_000 && cut[0]!.length < 25 * 32_000);
  });

  it("cuts long text after a sentence", () => {
    const text = "This is one sentence about a saree. ".repeat(40).trim();
    const parts = spokenParts(text);
    assert.ok(parts.length > 1 && parts.every((p) => p.length <= 450 && p.endsWith(".")));
    assert.equal(parts.join(" "), text);
  });

  it("asks Sarvam for a recording with the key, and keeps its answer out of errors", async () => {
    const seen: FormData[] = [];
    let status = 200;
    const transcribe = createSarvamTranscriber({
      apiKey: "k",
      fetchImpl: (async (_url, init) => {
        seen.push(init!.body as FormData);
        return new Response(JSON.stringify({ transcript: "secret words" }), { status });
      }) as typeof fetch,
    });
    assert.equal(await transcribe({ pcm16: sound(1), direction: "shopper", language: "od" }), "secret words");
    assert.equal(seen[0]!.get("language_code"), "od-IN");
    assert.equal(seen[0]!.get("mode"), "codemix");
    status = 500;
    await assert.rejects(transcribe({ pcm16: sound(1), direction: "stylist", language: "en" }), { message: "Sarvam STT HTTP 500" });
  });
});
