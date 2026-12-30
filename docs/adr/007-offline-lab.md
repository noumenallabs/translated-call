# ADR 007 · Evidence for browser speech decisions

**Status** Accepted for offline experiments only. [ADR 006](006-browser-offline.md) still blocks live calls. No production adapter, automatic downloads or credentials are part of this decision.

## Decision

Keep three independent sources of evidence. A finite controller model tests the rules. A scheduling simulator tests capacity assumptions. An isolated browser harness measures a specific inference implementation. A result must state which source produced it. Keep runnable experiments in [scripts/offline](../../scripts/offline) and regressions in [test/offline](../../test/offline). Preserve failures and compare candidates on exactly the same workloads.

**Current choice.** Carry bounded lookahead and a 1,450 ms preparation target into the next experiment. Retain ONNX Runtime's full graph optimization as the baseline. Neither choice establishes a feasible call. The first integration gate remains actual microphone recovery when the mixer dies.

## Reproduce

From the checkout root on Node 22.18 or later, run

```sh
npm run test:offline
mkdir -p results
npm run --silent lab:offline > results/lab.json
```

These commands need no models, browser, network or API key. CI runs the tests. The JSON contains shortest controller counterexamples for faulty versions, scheduling parameters, worst per-direction percentiles across seeds, completed counts, fault histograms, first failing seed and the simulated frontier. Replaying the same revision should give identical JSON. A missed percentile is the string `missed`.

For real inference, use trusted, preinstalled local dependencies. Tested with global Playwright, its Chromium installation, a separate node_modules directory containing onnxruntime-web 1.23.2 and fft.js 4.0.4, and the Tamil [Indic Tiny TTS](https://huggingface.co/spaces/sulabhkatiyar/indic-tiny-tts) export. Supply the directory containing config.json and onnx/{text_encoder,flow_decoder,vocoder}.onnx. Run on an otherwise idle machine, separately from timing-sensitive tests.

```sh
npm run --silent bench:offline -- "$TAMIL_MODEL" "$LAB_NODE_MODULES" > results/tts.json
node test/offline/mixer-probe.mjs
```

The benchmark assembles a temporary Manifest V3 extension with no host permissions and an offline browser context. It stages the trusted runtime WASM and local weights in browser storage via a file input, reloads the document, and starts a fresh worker for each condition. No user recordings are involved. Staging executable bytes this way is exclusive to this lab. Shipping requires packaged executable assets and catalog validation under ADR 006. This setup does not certify OS-level network isolation. The mixer probe is a separate baseline diagnostic whose two failure flags still block live admission.

## Controller verification

[control.mjs](../../scripts/offline/control.mjs) enumerates the reachable state graph breadth first until no new state appears. Each node includes a two-bit owner mask, epoch, committed gate mask, activation confirmation, sleep state, remaining lease, two one-chunk slots and the next sequence per listener. It explores two possible controllers, two grants, two sinks and two chunks per sink. Repeated delivery, misrouting and old generations are possible. Each rejected delivery is a self-loop. Expiry wins when the tick consumes the lease. A fresh health round trip can renew a live grant.

The monitor rejects multiple owners, incomplete activation, pending work after expiry, stale render, wrong destination and noncontiguous output. With no renewal, every tick must decrease the remaining lease or clear ownership. Thus recovery takes at most two ticks **if ticks actually advance**. No fairness or independent clock is proven for Chromium. The model abstracts revoke as simultaneous invalidation and omits physical track recovery, renderer scheduling, graph replacement and independent control-message loss. It cannot prove the extension implements these semantics.

The current bounds give 470 states and 3,242 transitions including rejected messages. Six intentionally defective versions must each produce a shortest witness. For example, the stale version arms once, revokes, arms again, confirms both gates, accepts epoch one's packet and renders it under epoch two. A frozen lease fails on the first suspended tick. The positive test also requires both streams to reach their ends, preventing a controller that drops everything from passing.

For conformance, instrument the future adapter at ARM, applied gate ACK, activation, credit consumption, actual render, revoke and watchdog expiry. Map physical identities to canonical epochs and sink indices and retain only synthetic event traces. Each observed transition must match a legal edge including the render effect. Reject unmapped transitions. Before treating the model as a release gate, split local and remote revocation, model delayed control messages and verify mute and expiry independently on each sink.

## Timing experiments

[experiment.mjs](../../scripts/offline/experiment.mjs) applies the same seeds 1–100 to every candidate. Each scenario offers 1,800 turns per listener per seed. Endpoints vary by ±100 ms around a common offset. Preparation varies by ±50 ms with a shared 200 ms slowdown on the first ten turns of each hundred. Playback is 2,091 ±300 ms and drain acknowledgement 160 ±40 ms. Other parameters follow ADR 006. Preparation is a hypothetical service time. Both listeners have independent compute with correlated slowdowns. A blocked worker contending for a shared CPU could behave differently.

Both traces are evaluated to identify the earliest fault. It cuts off both streams, including a start or acknowledgement tied with the fault. Unstarted turns count as infinite latency. Completion requires drain acknowledgement before cutoff. The 4,594,900 event-loop steps across 12 scenarios include counterfactual work after the opposite stream failed. They are neither completed utterances nor independent samples.

| Preparation assumption | Worst directional p95 with overlap, 4 s period | Completed per direction | Timing gate |
| ---: | ---: | ---: | --- |
| 1,700 ms | 2,708 ms | 180,000 | Fail |
| 1,500 ms | 2,508 ms | 180,000 | Fail |
| 1,450 ms | 2,458 ms | 180,000 | Pass |

Every serial configuration failed. At two-second periods every tested candidate failed, including overlap. Do not hide a missed turn by reporting only surviving calls. First measure playback occupancy and the real distribution of output length before pursuing shorter endpoint windows. The simple periodic trace in ADR 006 omits this jitter.

The simulator requires zero session faults and worst directional p95 ≤2,500 ms across these seeds. For a common workload it removes candidates dominated on both p95 and reserved normalized output bytes, retaining ties. The sole surviving point here reserves 2,304,000 bytes. Changing a service-time parameter does not implement a faster recognizer. This is a feasibility envelope, not an empirical optimum.

## Browser measurements

[benchmark.mjs](../../scripts/offline/benchmark.mjs) compares graph optimization levels in all/basic/basic/all order, one WASM thread, fixed noise seed and female Tamil voice. Each worker renders two fixed phrases four times each. Exclude the first pair per worker from warm summaries. Retain all samples, hashes, per-worker load times, complete waveform lengths, RMS and maximum absolute differences from the first full-optimization output per phrase. Hashing and comparison run outside synthesis timing.

| Linux Chromium 161.0.8219.4, Xeon Platinum 8573C | Full median | Basic median | Peak absolute difference |
| --- | ---: | ---: | ---: |
| Greeting | 276.1 ms | 291.2 ms | 0.00000232 |
| Come tomorrow, not today | 576.6 ms | 609.0 ms | 0.00005096 |

Six warm renders per cell share only two worker initializations. A pilot recorded 652.4 and 685.1 ms on the longer phrase, respectively. Machine variation exceeds the within-run speed difference. Full optimization repeated the reference hashes. Basic optimization changed samples without changing lengths. Numerical proximity cannot establish listener preference. This test uses a narrowly scoped native-script tokenizer, with no ASR, MT, live audio, concurrent English model or laptop measurements.

## How a candidate earns adoption

1. **Safety first.** Reject any stale output, wrong listener, loss of ordinary microphone recovery, consent bypass or inference egress. Replay all prior counterexamples and inject lost acknowledgements in a real host stand-in. A faster run cannot compensate for failure.
2. **Paired alternatives.** Compare final-only recognition against incremental recognition with final-only speech commitment. Compare full and basic WASM against quantized or GPU variants on identical inputs. Include fallback and device loss. Change one variable per comparison. Record model hashes, hardware, power state, thermal drift, cold start, resident memory, process CPU and energy per completed turn where available.
3. **Quality.** Split by speaker before tuning. Use ADR 006's held-out bilingual protocol. Measure ASR errors, meaning preservation, intelligibility, overlap failures and critical reversals in each direction. For incremental MT, measure prefix revisions and time to irrevocable error. Keep unstable hypotheses out of playback. No semantic rewriting.
4. **Decision rule.** Predeclare the primary metric. Compare paired runs and use speaker-clustered confidence intervals for quality. Require no safety regression and pass all absolute gates. For a speed claim require the lower 95% confidence bound on relative p95 improvement to exceed 5% across independent runs. Treat a noisy result as inconclusive. Retain genuinely distinct resource tradeoffs. Never rank missing energy or quality data as zero.
5. **Stopping rule.** Only call the evaluated set mature after representative hardware and both directions pass, the host conforms to the controller model, and the upper confidence bound for each remaining candidate's practical improvement falls below the chosen threshold or an explicit tradeoff remains. Reopen on new model, runtime, hardware or failure evidence. This lab has not reached that point.
