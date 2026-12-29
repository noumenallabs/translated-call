import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { wav } from "../scripts/audio.ts";
import { clipId, fixedLines, withLocalPhrases } from "../src/vendors/local-phrases.ts";
import type { TtsProvider } from "../src/vendors/types.ts";

const lines = fixedLines("od");
const greeting = lines[4];
const good = wav(Buffer.alloc(9602, 3), 24000);
async function collect(provider: TtsProvider, opts: Parameters<TtsProvider["synthesize"]>[0]) {
  const chunks = [];
  for await (const chunk of provider.synthesize(opts)) chunks.push(chunk);
  return chunks;
}
const cloud: TtsProvider = {
  name: "cloud",
  async *synthesize(opts) {
    opts.onCost?.({ inr: 1 });
    yield { pcm16: Buffer.alloc(10), sampleRate: 24000, isFinal: true };
  },
};
test("only reviewed exact matches play locally with no provider charge", async t => {
  const dir = mkdtempSync(join(tmpdir(), "clips-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = clipId(greeting, good);
  writeFileSync(join(dir, id + ".wav"), good);
  assert.equal(withLocalPhrases(cloud, dir, ""), cloud);
  const provider = withLocalPhrases(cloud, dir, id);
  let local = 0;
  let cost = 0;
  const opts = { ...greeting, onCost: () => cost++, onLocalPlayback: () => local++ };
  const chunks = await collect(provider, opts);
  assert.deepEqual(chunks.map(c => [c.pcm16.length, c.isFinal]), [[4800,false],[4800,false],[2,true]]);
  assert.equal(cost, 0);
  assert.equal(local, 1);
  for (const other of [lines[6], lines[5], { pace: 1 }, { languageCode: "ta-IN" },
    { text: greeting.text + " Anita" }, { text: "₹500" }]) {
    const before: number = cost;
    assert.equal((await collect(provider, { ...opts, ...other }))[0].pcm16.length, 10);
    assert.equal(cost, before + 1);
    assert.equal(local, 1);
  }
  const abort = new AbortController();
  const stream = provider.synthesize({ ...opts, signal: abort.signal })[Symbol.asyncIterator]();
  await stream.next();
  abort.abort();
  await assert.rejects(stream.next(), { name: "AbortError" });
  await assert.rejects(collect(provider, { ...opts, text: "₹500", signal: abort.signal }), { name: "AbortError" });
  assert.equal(cost, 6);
});
test("tampered, missing, silent and wrong-rate clips leave the cloud route unchanged", t => {
  const dir = mkdtempSync(join(tmpdir(), "clips-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = clipId(greeting, good);
  assert.equal(withLocalPhrases(cloud, dir, id), cloud);
  for (const bad of [good.subarray(0, 6000), wav(Buffer.alloc(9600), 24000), wav(Buffer.alloc(9600, 3), 16000)]) {
    const badId = clipId(greeting, bad);
    writeFileSync(join(dir, badId + ".wav"), bad);
    assert.equal(withLocalPhrases(cloud, dir, badId), cloud);
  }
  writeFileSync(join(dir, id + ".wav"), wav(Buffer.alloc(9602, 5), 24000));
  assert.equal(withLocalPhrases(cloud, dir, id), cloud);
});
