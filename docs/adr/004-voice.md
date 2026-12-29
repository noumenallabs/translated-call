# ADR 004 · Qualify voices separately from recognition and translation

**Status** Bulbul v4 Flash accepted as the general Economy voice. Reviewed clips are optional. VoxCPM2 is an offline candidate.

## Context

Callers judge a translation by the audible result. A correct transcript that becomes an unintelligible amount during synthesis or telephone playback is a failed turn. A public demo or a downloadable model is insufficient evidence of latency, uptime or commercial permissions. No customer audio goes to public inference demos.

## Routing decision

1. Premium plays the audio from Live. A missing answer must not trigger a second paid speech provider.
2. Economy can play a reviewed application phrase in Tamil, Malayalam, Bengali or Odia. Match language, voice, pace and exact text. Approval binds the prompt and WAV bytes by digest through LOCAL_PHRASE_IDS. Re-review after any change. Never populate the phrase directory from calls. Do not cache names, prices, custom greetings or customer speech.
3. Use Sarvam Bulbul v4 Flash for other Economy synthesis. An absent, invalid or unapproved clip is a miss. A synthesis failure before audio starts may incur one bounded session retry. Once playback has begun, avoid replaying the whole line. Separate request costs from local playback in metrics.

[Phrase preparation](../LOW-COST-SPEECH.md) describes the review procedure. The extension opens both directions without a spoken greeting. Estimate savings from observed eligible phrase hits, excluding greetings that are never played. Divide by completed successful calls and include failed attempts, retries and compute costs.

## VoxCPM2 evaluation

[OpenBMB VoxCPM2](https://github.com/OpenBMB/VoxCPM) is a speech synthesizer. Its published list covers English and Hindi among the current call languages. It cannot replace the recognizer, translator or all Bulbul voices. Start with the [Q8_0 base and F16 acoustic conversion](https://huggingface.co/DennisHuang648/VoxCPM2-GGUF/tree/169f64d8b98bbaab1761e4ca3a83e6af653456cc) and the [llama.cpp-omni runtime](https://github.com/tc-mb/llama.cpp-omni). Verify artifact hashes and review the conversion and runtime licenses independently of the upstream model license before deployment.

Run the following probe with local files. It takes no call data, supplies no API credentials to the child and deletes generated samples. It measures cold process latency to the first logged nonempty chunk and wall time divided by generated duration. It uses CPU streaming, seed 42, ten flow steps and a timeout per phrase.

```sh
python3 scripts/local/bench_voxcpm.py /path/to/voxcpm2-cli /path/to/BaseLM-Q8_0.gguf /path/to/Acoustic-F16.gguf
```

### Workstation result

Both cold probes exceeded the 120-second deadline for a single short price statement. The CPU configuration is excluded from live routing on this workstation.

| Synthetic input | First nonempty chunk logged | Result |
| --- | ---: | --- |
| The price is five hundred rupees. | 45.0 s | Timed out |
| कीमत पाँच सौ रुपये है। | 21.6 s | Timed out |

This was one process per language on x86-64 Linux with a four-CPU quota and a 32 GiB memory limit. The machine also ran verification jobs, so these observations describe a shared machine under load. They include model loading and logging delay. Neither sample finished. There is no complete audio duration, real-time factor or listening score. The difference between these observations cannot be attributed to language.

The build used the llama.cpp-omni master archive with native CPU optimizations. GCC rejected a duplicate explicit instantiation in llama-model-loader.cpp where LLAMA_MAX_LAYERS already equalled 512. The evaluation build removed the redundant fixed-size uint32_t instantiation. No third-party runtime changes or weights ship with the application. Pin and review a reproducible upstream build before further qualification.

Observed SHA-256 digests identify the files used in this run. Verify the publisher independently before loading third-party weights.

| File | SHA-256 |
| --- | --- |
| Acoustic-F16.gguf | `5bde898488ad635ff55d24da53543768fa33d5e5cdc538ce190e5ef831038e85` |
| BaseLM-Q8_0.gguf | `0113177abd11303503bf0b705e1613ec5f0a8508cc74a7dfd0f99312b962a962` |

### Promotion criteria

A real-time factor above one means the generator falls behind playback. Re-evaluate a warm persistent process alongside both local workers before making a hardware decision. Measure sustained two-way load, first playable audio, clipping, memory pressure, queue growth and interruption handling. Have native listeners compare identical transcripts through the complete call codec. Use prices, phone numbers, proper names, questions, negation, code switching and shop noise. Require an agreed latency budget, acceptable intelligibility, lower all-in cost and confirmed rights for the specific voice. Voice cloning and reference audio are outside this decision.

VoxCPM2 has no runtime route. Introducing one requires a superseding decision with results by language and workstation class. To roll back local phrases, clear LOCAL_PHRASE_IDS and restart after ending the call. Review any resulting increase in paid synthesis.
