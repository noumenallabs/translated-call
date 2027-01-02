# Local recognition and translation with Bulbul playback

For `npm run start:engines`, see the [two-engine desktop decisions](adr/README.md). This mode offers Economy with local recognition and translation plus Sarvam voice, and Premium with Gemini Live 1. Its provider and spending policies differ from the original deployment.

**Experimental.** This Linux desktop mode sends only voice synthesis requests to Sarvam. The local gateway starts two persistent Python processes over private pipes. TinyASR, Silero and TinyLID handle audio. Two IndicTrans2 INT8 models handle translation. What the translation model returns goes to Bulbul v4 Flash as it is. An already approved [fixed phrase](LOW-COST-SPEECH.md) can play locally.

The normal server and hosted service keep their existing behavior. The extension still uses its Sarvam selection. Check for `"hybrid":true` in the server startup log to confirm the local route. If the local runtime fails, there is **no automatic cloud recognition or translation fallback**. A failed line is withheld. Stop and restart the server if a worker exits. Switching back to `npm start` explicitly restores the original paid pipeline.

## Setup and verification

Tested on x86-64 Linux (Node 24, Python 3.12, Rust 1.101) and, by the "Local mode on Windows" workflow, on a Windows Server runner. Use an environment with rustc (2024 edition), a C linker and Python venv. Run at the repository root. Setup downloads pinned public runtime sources and model assets, verifies their SHA-256 digests and compiles the native library under the ignored cache/hybrid directory. Supply chain review and license compliance remain the operator's responsibility.

```sh
npm ci
npm run setup:local
npm run check:hybrid
```

`setup:local` shows the requirements beside what the computer has (8 GB of memory, 4 cores, 3 GB of free disk, Python 3.12 and rustc) and downloads about 1.1 GB only after a yes. A computer short of any of them is told so and nothing is downloaded. `--yes` skips the question. The three hardware figures are estimates in `src/computer.ts`, not yet tried on a modest computer. `PYTHON` chooses the Python to build with.

On a computer without compilers, put the workflow's `local-windows-prebuilt` files in `cache/prebuilt` first. Setup then needs neither rustc nor the C++ build tools, only Python 3.12. Without them, Windows needs both.

## This computer

While translation is on, the popup's settings have a **This computer** line: the memory and processor the program and its two models use, the disk the downloads take and what is left, and how long the last line took to hear and translate. The card turns amber with "This computer is busy. Translation is slow" when that was over two seconds. The voice is not counted: it comes from Sarvam.


The check runs a Bengali greeting through English into Telugu, then sends a synthetic Bengali recording of a 500-rupee price through recognition and translation. It checks that Telugu reaches the voice request and simulates the Bulbul HTTP response. It exercises the call session at 40 ms per audio frame. It requires no API keys and makes no inference requests to external services. It cannot assess Bulbul's pronunciation or WhatsApp playback.

To use the experimental route for a real call set SARVAM_API_KEY in .env, disable mock mode and run `npm run start:hybrid`. **Real voice requests incur charges.** The normal 8080 gateway and extension setup apply. LOCAL_MODELS and LOCAL_PYTHON override the cache directory and Python executable, respectively. Set them in the shell for the offline check. Neither Python process receives the gateway API keys. The ordinary call metrics and privacy settings still apply. Speech recognition is recorded as tinyasr-local, translation as indictrans2-local, and voice usage separately.

## Voice messages

Voice messages (not calls) can use this computer with the normal `npm start` server. Choose it under "Voice messages use" in the
voice reply sheet.

```sh
npm run setup:local                      # listening and translation, about 1.1 GB, once
npm run setup:voices -- en te hi ta kn   # the free voices, about 90 MB a language
```

Name the owner's own language and every customer language. The codes are en hi ta te kn ml mr bn gu pa od. The voices are
[Indic Tiny TTS](https://huggingface.co/sulabhkatiyar/indic-tiny-tts-hindi) by Sulabh Katiyar (CC BY 4.0 weights, MIT code),
pinned by revision and SHA-256 in `scripts/local/voices.sha256`. They are plainer than Sarvam's, and only two exist: female
and male. Setup downloads from Hugging Face, which may ask it to slow down; it waits and carries on.

A recording is cut at a pause into pieces under 19 seconds, so the 20-second limit of a call does not apply. The first message
after the server starts also loads the models and takes longer.

## Behavior and limits

- Send 16 kHz mono PCM16 from the extension. Silero processes 32 ms windows, keeps 320 ms of onset context and waits for 640 ms of quiet. Recognition receives a complete utterance. No partial digits go to translation. Continuous speech beyond the 20-second buffer stops that stream with an error. The current implementation supports one active call as the intended workload.
- Customer recognition uses the selected language. Telugu owner mode stays pinned to Telugu. In English owner mode TinyLID can switch a turn to Telugu above a confidence threshold of 0.8. Code switching and low-confidence speech still need human evaluation.
- Non-English pairs go through English, because the direct Indic-to-Indic export lost amounts in the [earlier evaluation](LOCAL-SPEECH-EVALUATION.md). The models work sentence by sentence without chat history or store terminology. Nothing checks or rewrites a line by its content, so a wrong or missing price is spoken as the model wrote it. An empty answer is a failed line.
- Pause and stop invalidate buffered recognition and pending responses. Model queues are bounded. The default translation deadline covers the full turn including both stages. There are no speculative paid retries for local requests.
- Before customer use, benchmark two-way latency, phone numbers, mixed-language speech, noisy shops and payment instructions with native speakers and consented human recordings. Savings and live accuracy remain unmeasured.

## Offline observations

In the original nine-language price set, the direct local model omitted the amount on 18 of 18 Telugu translations. An English pivot preserved the number on some examples but introduced a purchase claim on two. The number checks and fixed price sentences that once covered this were removed, so expect dropped or changed amounts on these directions.

Native recognition produced final transcripts for 24 clean synthetic clips in Bengali, Tamil, Malayalam and Odia. Median local processing time was 225 ms and the slowest clip took 610 ms, including VAD and decoding of buffered audio. This excludes model startup, real-time capture, the wait for silence, translation, synthesis and network delay.

## Sources and redistribution

[TinyASR and its models](https://github.com/dkaraush/tinyasr/tree/8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0) use GPL-3.0-or-later. Review corresponding-source obligations before distributing the application or artifacts. Separate processes do not establish a license exemption. The [store exception](https://github.com/dkaraush/tinyasr/blob/main/LICENSE-EXCEPTION.md) retains source-sharing obligations. [Silero VAD](https://github.com/snakers4/silero-vad) uses MIT. The [forward](https://huggingface.co/hari31416/indictrans2-en-indic-dist-200M-ONNX-int8) and [reverse](https://huggingface.co/hari31416/indictrans2-indic-en-dist-200M-ONNX-int8) IndicTrans2 exports are tagged MIT. No third-party weights, compiled binaries or downloaded source files are committed.

The short test WAV was generated from “দাম ₹500।” using [Sulabh Katiyar’s Indic Tiny TTS Bengali](https://huggingface.co/sulabhkatiyar/indic-tiny-tts-bengali), female voice, seed 0, with [AI4Bharat Rasa](https://huggingface.co/datasets/ai4bharat/Rasa) training data, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), and Vocos by Hubert Siuzdak. It contains no customer audio.
