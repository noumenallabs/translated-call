import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { localRecognition, localTranslation } from "../src/vendors/local-pipeline.ts";
import { localWorker } from "../src/vendors/local-worker.ts";
import { createTranslator } from "../src/vendors/translator.ts";
import type { SttEvent } from "../src/vendors/types.ts";
import type { TranslateInput } from "../src/prompt.ts";

const input: TranslateInput = {
  src: "bn", dst: "te", text: "500 টাকা দিন।", context: [], storeWords: [], placeholders: [],
  speakerRole: "shopper", listenerRole: "stylist", speakerGender: "female", listenerGender: "male",
};

test("Indian languages go through English, and what the model returns is spoken as it is", async () => {
  const calls: string[] = [];
  const candidate = localTranslation(async ({src, dst}) => {
    calls.push(src + ">" + String(dst));
    return dst === "en" ? "Price Rs 500." : "దీని ధర రూ.";
  });
  assert.equal(await candidate.translate(input, new AbortController().signal, () => assert.fail()), "దీని ధర రూ.");
  assert.deepEqual(calls, ["bn>en","en>te"]);
});

test("an empty answer from the model is a failed line, with no paid route behind it", async () => {
  const translator = createTranslator({primary: localTranslation(async () => "")});
  const result = await translator.translate({ ...input, direction: "shopper" });
  assert.deepEqual(result.flags, ["failed"]);
  assert.equal(result.translatedText, "");
  assert.equal(result.fallbackUsed, false);
});

test("the second sentence is translated separately, and a failed second half drops the whole turn", async () => {
  const req = { ...input, src: "en" as const, dst: "bn" as const, text: "Do not pay today. Pay tomorrow." };
  const candidate = localTranslation(async ({text}) => text === "Pay tomorrow." ? "কাল টাকা দিন।" : "আজ টাকা দেবেন না।");
  assert.equal(await candidate.translate(req, new AbortController().signal), "আজ টাকা দেবেন না। কাল টাকা দিন।");
  const failed = localTranslation(async ({text}) => text === "Pay tomorrow." ? "" : "আজ টাকা দেবেন না।");
  await assert.rejects(failed.translate(req, new AbortController().signal));
});

test("cancelling the English pivot prevents the next stage", async () => {
  const ctl = new AbortController();
  let count = 0;
  const candidate = localTranslation(async () => { count++; ctl.abort(); return "Price 500"; });
  await assert.rejects(candidate.translate(input, ctl.signal));
  assert.equal(count, 1);
});

test("a reset or close discards late recognition even if a worker ignores abort", async () => {
  const events: SttEvent[] = [];
  const provider = localRecognition(async msg => msg.op === "audio" ?
    [{ type: "final", text: "500", language: "or-IN" }] : []);
  const stream = provider.openStream({languageCode:"or-IN", direction:"shopper", onEvent:e => events.push(e)});
  stream.sendAudio(Buffer.alloc(1280));
  stream.reset!();
  await tick();
  assert.equal(events.length, 0);
  stream.sendAudio(Buffer.alloc(1280));
  await tick();
  stream.sendAudio(Buffer.alloc(1280));
  stream.close();
  await tick();
  assert.deepEqual(events, [{type:"final", direction:"shopper", text:"500", language:"or-IN"}]);
});

test("never speak a partial or wrong-language result, or leak a worker error", async () => {
  for (const response of [ [{type:"partial", text:"1234"}], [{type:"final", text:"1234", language:"hi-IN"}], null ]) {
    const events: SttEvent[] = [];
    const provider = localRecognition(async msg => {
      if (msg.op !== "audio") return [];
      if (!response) throw Error("secret transcript");
      return response;
    });
    const stream = provider.openStream({languageCode:"ta-IN", direction:"shopper", onEvent:e => events.push(e)});
    stream.sendAudio(Buffer.alloc(1280));
    await tick();
    assert.deepEqual(events.map(e=>e.type), ["error"]);
    assert.doesNotMatch(JSON.stringify(events), /secret|1234/);
  }
});

test("missing local runtime fails startup without sending audio elsewhere", async () => {
  const w = localWorker("recognition", ".", "/missing-local-python");
  await assert.rejects(w.started, /unavailable/);
  await assert.rejects(w.request({op:"open"}));
  w.close();
});
