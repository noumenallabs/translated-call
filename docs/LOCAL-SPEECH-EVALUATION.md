# Local Indian speech evaluation

Keep Sarvam as the production default. The direct Telugu translation path lost amounts, one Bengali translation omitted a payment instruction, and voice normalization exposed a formatting bug. These are commercial blockers in the tested pipeline. Results apply to these exports and decoding settings only.

## Translation

Used Hari31416's public IndicTrans2 INT8 ONNX exports for [English to Indic](https://huggingface.co/hari31416/indictrans2-en-indic-dist-200M-ONNX-int8), [Indic to English](https://huggingface.co/hari31416/indictrans2-indic-en-dist-200M-ONNX-int8) and [Indic to Indic](https://huggingface.co/hari31416/indictrans2-indic-indic-dist-320M-ONNX-int8). Used the English export's greedy translation helper across all three, a 48-token limit and IndicTransToolkit 1.1.1. No comparison to full-precision originals.

| Direction | Examples | Median / p95 ms |
|---|---:|---:|
| English to ten languages | 60 | 445 / 929 |
| Back to English | 60 | 259 / 536 |
| Nine customer languages to Telugu | 54 | 361 / 794 |
| Telugu to Hindi | 6 | 819 / 1116 |

The six prompts covered a greeting, 500 and 5,000 rupees, a payment negation, a synthetic phone sequence and UPI. Reverse and cross-language inputs came from the forward translations. They are correlated examples, with no independent native reference.

- All 18 customer-to-Telugu price translations dropped the numeric amount. Hindi “इसकी कीमत 500 रुपये है।” became “దీని ధర రూ.” The equivalent 5,000 prompt returned the same output. Both Hindi cases also failed with uncached decoding. The nine phone strings survived the main cached path into Telugu.
- “Do not pay today. Pay tomorrow.” became “আজ টাকা দেবেন না।” in Bengali. Translating “Pay tomorrow.” separately produced “কাল টাকা দিন।” Sentence splitting recovered this example but needs wider testing.
- The Bengali return translation converted “দাম 5 হাজার টাকা।” (5 thousand) to “The price is Rs. 5.” This thousand-fold error rules out treating round-trip agreement as a safety check on its own.
- English to Malayalam rendered 5,000 as “5, 000”. Passing that string to the voice frontend gave “അഞ്ച്, പൂജ്യം പൂജ്യം പൂജ്യം” (five, zero zero zero). Direct ₹5,000 input normalized correctly. Test both translated text and final speech input for amounts, units and negations before playback.

## Speech

[Indic Tiny TTS](https://huggingface.co/spaces/sulabhkatiyar/indic-tiny-tts) by Sulabh Katiyar, using the Odia package runtime with each language's ONNX weights. Two voices × two seeds × six prompts per language. Each of the 96 clean 24 kHz synthetic outputs was resampled to 16 kHz and transcribed using [IndicConformer 120M](https://huggingface.co/sulabhkatiyar/indicconformer-120m-onnx) with greedy CTC. Repeated recognition with additive white noise at 10 dB SNR. Match counts compare text after NFC normalization and removal of all except letters, marks and numbers. Spelling differences count as failures. This measures the combined path, not either model's accuracy in isolation.

| Language | Synthesis median / p95 ms | Recognition median / p95 ms | Clean exact /24 | Noisy exact /24 |
|---|---:|---:|---:|---:|
| Bengali | 368 / 925 | 256 / 820 | 21 | 16 |
| Malayalam | 170 / 588 | 252 / 1096 | 13 | 11 |
| Odia | 374 / 1427 | 320 / 780 | 16 | 19 |
| Tamil | 418 / 1585 | 213 / 504 | 20 | 17 |

Timings exclude model load and the first sample for each speech stage. Recognition includes feature extraction on the clean signal. Synthesis measures the complete waveform. Timing outliers matter for calls even when total synthesis throughput exceeds real time. The noisy Odia improvement shows how unstable small samples can be.

## Environment and limits

Xeon Platinum 8573C, four CPU equivalents, 32 GiB memory limit, no visible GPU. Python 3.12, two ONNX threads per session, idle spinning disabled in the reported speech pass. Some translation and speech runs overlapped and the machine was downloading weights. Nearest-rank p95. These are exploratory wall times, not production latency guarantees. No WhatsApp audio, human listening panel, paid API, or Sarvam baseline. [IndicF5](https://huggingface.co/ai4bharat/IndicF5) and [Indic Parler](https://huggingface.co/ai4bharat/indic-parler-tts) require gated access and were not run.

Tiny TTS model credits go to Sulabh Katiyar and the [AI4Bharat Rasa dataset](https://huggingface.co/datasets/ai4bharat/Rasa) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Vocos by Hubert Siuzdak. The recognition models are AI4Bharat IndicConformer exports by Sulabh Katiyar. No models are redistributed.

## Svara CPU feasibility

[Kenpath Svara INT4](https://huggingface.co/kenpath/svara-tts-v1-openvino-int4) used OpenVINO on CPU with four threads and [SNAC ONNX](https://huggingface.co/onnx-community/snac_24khz-ONNX). Greedy argmax, capped at 350 generated tokens. The model card suggests sampling with a repetition penalty. This probe measures compute feasibility only. Greedy decoding can collapse into repetition and cannot establish the model's voice quality.

The Hindi greeting reached the token cap. Generating seven tokens took 27.25 seconds including first-inference overhead. Decoding the full 4.27 seconds of waveform took 138 seconds including generation, excluding model compilation. The waveform was highly repetitive. The warm Telugu run still took 3.89 seconds to produce seven tokens (one 85 ms frame). The full Telugu waveform was 1.37 seconds long and took 49.47 seconds. This configuration is too slow for live calls on this CPU.
