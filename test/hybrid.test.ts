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

test("both translation stages preserve amounts and never call a paid route", async () => {
  const calls: string[] = [];
  const candidate = localTranslation(async ({src, dst}) => {
    calls.push(src + ">" + String(dst));
    return dst === "en" ? "Price Rs 500." : "ధర 500 రూపాయలు.";
  });
  assert.equal(await candidate.translate(input, new AbortController().signal, () => assert.fail()), "ధర 500 రూపాయలు.");
  assert.deepEqual(calls, ["bn>en","en>te"]);
});

test("missing, inserted, reordered and ambiguous numbers block playback", async () => {
  for (const [text, output] of [
    ["₹500", "దీని ధర రూ."], ["₹500", "₹5000"], ["Hello", "500"],
    ["₹500 then ₹250", "₹250 then ₹500"], ["₹500", "500 500"], ["₹5000", "5, 000"],
    ["00123", "123"], ["দাম পাঁচ হাজার টাকা।", "Price 5."],
    ["9876543210", "9876543212"], ["আমাকে 5 হাজার টাকা দিন।", "Rs 5."], ["₹500", ""],
  ]) {
    const translator = createTranslator({primary: localTranslation(async () => output)});
    const result = await translator.translate({ ...input, text, direction: "shopper" });
    assert.deepEqual(result.flags, ["failed"], text);
    assert.equal(result.translatedText, "");
    assert.equal(result.fallbackUsed, false);
  }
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

test("simple shop prices preserve the full Telugu sentence in the nine-language regression set", async () => {
  const samples = [
    ["hi", "इसकी कीमत 500 रुपये है।", "इसकी कीमत 5,000 रुपये है।"],
    ["ta", "இதன் விலை 500 ரூபாய்.", "இதன் விலை 5,000 ரூபாய்."],
    ["bn", "দাম 500 টাকা।", "দাম 5 হাজার টাকা।"],
    ["ml", "500 രൂപയാണ് വില.", "5,000 രൂപയാണ് വില."],
    ["od", "ଏହାର ମୂଲ୍ଯ଼ 500 ଟଙ୍କା।", "ଏହାର ମୂଲ୍ଯ଼ 5 ହଜାର ଟଙ୍କା।"],
    ["kn", "ಬೆಲೆ 500 ರೂ.", "ಇದರ ಬೆಲೆ 5,000 ರೂ."],
    ["gu", "તેની કિંમત 500 રૂપિયા છે.", "તેની કિંમત 5,000 રૂપિયા છે."],
    ["pa", "ਇਸ ਦੀ ਕੀਮਤ 500 ਰੁਪਏ ਹੈ।", "ਇਸ ਦੀ ਕੀਮਤ 5,000 ਰੁਪਏ ਹੈ।"],
    ["mr", "त्याची किंमत 500 रुपये आहे.", "याची किंमत 5 हजार रुपये आहे."],
  ] as const;
  const candidate = localTranslation(async () => assert.fail("plain price reached the neural translator"));
  const signal = new AbortController().signal;
  for (const [src, small, large] of samples) {
    assert.equal(await candidate.translate({ ...input, src, text: small }, signal), "దీని ధర ₹500.");
    assert.equal(await candidate.translate({ ...input, src, text: large }, signal), "దీని ధర ₹5000.");
  }
  await assert.rejects(candidate.translate({ ...input, src: "ml", text: "5, 000 രൂപയാണ് വില." }, signal), /Ambiguous/);
});

test("a question, negation or counteroffer is never replaced with a fixed price statement", async () => {
  const candidate = localTranslation(async () => { throw Error("requires translation"); });
  for (const text of ["Is the price ₹500?", "The price is not ₹500.", "The price is ₹500?", "The price is ₹500 after discount."]) {
    await assert.rejects(candidate.translate({ ...input, src: "en", text }, new AbortController().signal), /requires translation/);
  }
});
