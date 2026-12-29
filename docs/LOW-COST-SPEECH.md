# Lower-cost translated calls

Keep Sarvam on live calls. First compare Google Standard against Bulbul Flash for one language pair at a time. Changing only synthesis keeps recognition and translation stable, so listeners can judge the voice and the delay. The experiment has no built-in HTTP client, credentials or production routing. It uses synthetic WAVs in tests.

## Reproduce the estimate offline

```sh
npm run speech:compare
npm run speech:compare -- --owner te --customer od --minutes 10 --fx 90
npm run speech:compare -- --streams 1 --turns 16 --chars 200
node --test test/speech-options.test.ts
```

The default example is a 10-minute English–Hindi call at an illustrative ₹90/USD. Each side generates 200 characters per call minute, or 4,000 total. Both microphones submit the full call, or 20 audio minutes. There are 10 turns per minute across both speakers. Use actual traffic estimates when available.

| Recognition | Voice | Estimated speech cost | What needs checking |
|---|---|---:|---|
| Sarvam | Bulbul Flash | ₹17.80 | Compare submitted audio with billed seconds |
| Sarvam | Google Standard | ₹11.24 | First sound and naturalness |
| Soniox | Google Standard | ₹5.04 | Streaming accuracy and session billing |
| Groq Whisper Turbo | Google Standard | ₹2.64 | File upload delay and clip minimums |
| Cloudflare Whisper Turbo | Google Standard | ₹2.36 | Turn detection, language coverage and delay |

These are scenario estimates excluding text translation, retries, hosting, taxes and free allowances. The last two rows model clip processing. Neither has been qualified for conversational streaming. For Odia, the calculator retains Flash for the customer and Google for the owner (₹14.52). It omits unverified recognition routes.

## Rate sources and limits

- [Sarvam pricing](https://docs.sarvam.ai/api/getting-started/pricing) gives ₹0.49 per audio minute and ₹2 per 1,000 Flash characters. The calculator uses the pay-as-you-go rates in `src/prices.ts` regardless of the local plan.
- [Google pricing](https://cloud.google.com/text-to-speech/pricing) lists Standard at $4 per million characters after its allowance. [Voice listings](https://cloud.google.com/text-to-speech/docs/voices) cover ten project languages with Standard A/B. The [synchronous endpoint](https://cloud.google.com/text-to-speech/docs/reference/rest/v1/text/synthesize) returns the entire utterance. Splitting that response into playback frames does nothing to reduce time waiting for the first sound. [Bidirectional streaming](https://cloud.google.com/text-to-speech/docs/create-audio-text-streaming) has different voice requirements.
- [Soniox](https://soniox.com/pricing) quotes roughly $0.12 per streaming hour. Actual token charges vary. Assume two full sessions even when fewer audio samples are sent. [Direct translation](https://soniox.com/docs/stt/concepts/supported-languages) could remove a separate request, but incurs extra output costs and needs its own quality review.
- [Groq](https://console.groq.com/docs/speech-to-text) lists $0.04/hour with a ten-second minimum per request. The estimate assumes equal clip lengths and one request per turn. For mixed lengths, sum the greater of ten seconds and each clip duration separately. The estimate can understate the bill.
- [Cloudflare](https://developers.cloudflare.com/workers-ai/models/whisper-large-v3-turbo/) lists $0.000513 per audio minute. Verify each language independently, especially code-switching.

## Next experiments

1. Measure silence locally. Compare [Silero VAD](https://github.com/snakers4/silero-vad) decisions with synthetic or consented clips before dropping any frames. Preserve word starts, pauses and end-of-turn silence. Test quiet speakers, overlap, packet loss, background music and single-word answers. The `--streams` argument is total submitted minutes per call minute. Reducing it from 2 to 1 would save ₹4.90 over ten minutes **if** Sarvam bills only the submitted duration.
2. Run blinded native-speaker comparisons on approved samples. Include prices, phone numbers, addresses, names, negations and Telugu–English switches. Record incorrect critical details separately. Measure median and p95 end-of-speech to first audible playback, interruption cut-off, failures and cost per successful turn against Sarvam. Reject regressions before enabling any pair.
3. Before any external trial, review data handling and consent for each new provider. Require an explicit spend cap, an allowlist of languages and an immediate rollback. Avoid retrying after playback starts or duplicating requests across paid providers.
4. At sustained volume, benchmark [Indic Parler TTS](https://huggingface.co/ai4bharat/indic-parler-tts) for local synthesis including Odia. Include idle GPU time, peak concurrency, maintenance and failover in the cost per call.

## Indian models on Hugging Face

See the [local CPU evaluation](LOCAL-SPEECH-EVALUATION.md) for observed price omissions, speech timings and deployment limits.

Start with [Indic Tiny TTS](https://huggingface.co/spaces/sulabhkatiyar/indic-tiny-tts) for the customer voice. The [Odia](https://huggingface.co/sulabhkatiyar/indic-tiny-tts-odia), [Tamil](https://huggingface.co/sulabhkatiyar/indic-tiny-tts-tamil), [Bengali](https://huggingface.co/sulabhkatiyar/indic-tiny-tts-bengali) and [Malayalam](https://huggingface.co/sulabhkatiyar/indic-tiny-tts-malayalam) cards describe CPU inference and CC BY 4.0 weights. Include credits for the model and training data and review the runtime and third-party notices before distribution. Keep customer data out of public Spaces.

Run `npm run speech:compare -- --customer od`. With the default traffic, replacing only the customer voice leaves ₹9.80 for recognition and ₹4 for the owner's voice. Local processing, failures and fallback must together cost less than ₹4 per call to beat all-Sarvam. Against Google Standard on languages where available, the same 2,000 characters cost only ₹0.72. Measure idle costs per completed call. The calculator models provider spend only.

For the first offline prototype, load one pinned voice model on the owner's computer. Map project code `od` to model code `or`. Feed synthetic translated turns directly into a local worker, resample to the playback format and discard stale audio on interruption. Compare cold and warm starts under concurrent WhatsApp audio load. Include ₹500 versus ₹5,000, mixed-script product names and phone digits. Published throughput on a laptop does not establish first-sound delay or native-listener accuracy.

| Other candidate | Use | Open question |
|---|---|---|
| [Kenpath Svara INT4](https://huggingface.co/kenpath/svara-tts-v1-openvino-int4) · [Space](https://huggingface.co/spaces/kenpath/svara-tts) | Local synthesis including Indian English and Telugu, excluding Odia | Verify base-model rights, memory and time to first sound on target machines |
| [IndicConformer 120M ONNX](https://huggingface.co/sulabhkatiyar/indicconformer-120m-onnx) · [AI4Bharat Space](https://huggingface.co/spaces/ai4bharat/indic-conformer) | Per-language recognition, about 470 MB each, covers all customer languages and Telugu | Batch inference needs endpointing. English needs a separate route. Check model and source licenses |
| [IndicTrans2 English to Indic](https://huggingface.co/ai4bharat/indictrans2-en-indic-dist-200M), [reverse](https://huggingface.co/ai4bharat/indictrans2-indic-en-dist-200M), [Indic to Indic](https://huggingface.co/ai4bharat/indictrans2-indic-indic-dist-320M) | Offline translation including direct Telugu pairs | Check access terms, number preservation and loss of conversational context |
