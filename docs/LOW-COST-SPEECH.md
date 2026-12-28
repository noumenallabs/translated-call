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
