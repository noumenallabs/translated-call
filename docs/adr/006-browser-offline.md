# ADR 006 · Browser-only, two-way interpretation on a shop computer

**Status** Proposed. Authorize a feasibility experiment only. No live pair is qualified.
**Baseline** [83827aa](https://github.com/noumenallabs/translated-call/tree/83827aa) · Chrome MV3 · one profile, one connected call, two listeners.
**Decision owner** Extension and speech runtime maintainers. Revisit after the first complete pair or a failed recovery gate.

See [ADR 007](007-offline-lab.md) for the executable controller model, duplex jitter results and revised 1,450 ms preparation target.

## 1. Decision

Build an independently installable **offline-only extension variant** from shared audio sources. Keep an extension tab open for setup, model ownership and controls. Use dedicated workers for inference. Keep the existing desktop and hosted implementations unchanged. Install only one variant in a test profile. Disable automatic online fallback, automatic call resumption and unattended model installation.

Start with **English owner ↔ Tamil customer**, using a headset. This is a proposed experiment, not a default language change. It exercises an Indian voice we measured, a browser translation pair advertised in both directions and two independent recognizers. The first gating question is whether we can synthesize English back to the owner while the Tamil voice stays resident. Telugu remains a priority but needs its own recognition, translation and voice evidence. Do not infer pair support from a list of languages.

“Offline” applies to the speech computation. WhatsApp still carries the call over its own network. Setup may require downloads before a call. During interpretation there is no local server, account key, native helper, remote inference, model fetch, analytics upload or loopback socket. A machine with missing assets keeps ordinary calling. Operators who want another engine must end this mode explicitly.

**Scope exclusions.** No automatic language switching, price templates, number validation, pronunciation rewrites, semantic repair, verification translation or LLM agent. Speak the translation returned by the selected model. Use text for details that require exact reproduction. Limit text processing to the engine's documented representation, for example Unicode normalization and tokenization. Unsupported input is a visible failure. Never synthesize a guessed substitute.

## 2. Evidence and unknowns

The standalone page probe and WAV files are in the external workspace archive `browser-speech.zip`. The MV3 experiment below was separate. Reproduce on release hardware before accepting any timing. Linux headless Chromium 161.0.8219.4, ONNX Runtime Web 1.23.2, one WASM thread, one language resident at a time. Disk-backed Playwright routes supplied assets to an offline page. A fixed seed, one female voice and the same short native-script sentence were used in each language. The last three of four complete renders give the warm median.

| Target | Model initialization | Warm full render | PCM duration | Render / duration |
| --- | ---: | ---: | ---: | ---: |
| Tamil | 4,390 ms | 609 ms | 2.091 s | 0.29 |
| Bengali | 2,727 ms | 522 ms | 1.696 s | 0.31 |
| Malayalam | 3,147 ms | 419 ms | 1.429 s | 0.29 |
| Odia | 2,945 ms | 545 ms | 1.995 s | 0.27 |

The page connected the final buffer to a MediaStream destination. A separate local Python recognizer recovered all four sentences ignoring punctuation. There was no live call, arbitrary-text frontend, duplex contention or listener assessment. The ratios describe whole-utterance computation. Playback cannot begin until synthesis completes.

A second experiment used a minimal MV3 extension with no host permissions, offline context and `connect-src 'none'`. After file import into OPFS and page reload, a classic dedicated worker loaded the Tamil graphs from OPFS and ran the same sentence. Initialization took 1,814 ms. Renders took 835, 788, 554 and 611 ms. Each produced 50,176 non-silent mono samples at 24 kHz. The experiment supplied WASM bytes from local test storage. The shipped runtime must load only build-pinned executable bytes, never a user-supplied WASM module. This test covered neither a full browser restart nor a real-time audio deadline.

The extension document reported `downloadable` for English ↔ Tamil and English ↔ Telugu. An earlier page probe also advertised English ↔ Hindi, Bengali, Kannada and Marathi. Malayalam, Odia, Punjabi and Gujarati were unavailable with English. Only English and Hindi returned downloadable local speech recognition among the tested languages. No translation pack was exercised. A browser exposing an API or WebGPU says little about usable capacity.

## 3. Admission is a conjunction

Let A and B be the two selected languages and H the exact browser, OS, machine, pinned asset revisions and observable browser component state. Define

```text
path(x,y,H) = ASR(x,H) ∧ MT(x,y,H) ∧ PCMVoice(y,H)
ready(A,B,H) = path(A,B,H) ∧ path(B,A,H)
               ∧ simultaneousWarmFit(H) ∧ isolatedRuntime(H)
               ∧ audioRecoveryProven(H) ∧ duplexQualified(A,B,H)
start = ready ∧ informedAgreement ∧ freshUserAction ∧ singleUnambiguousCall ∧ readableUnmutedMic
```

Each term requires an executable test. Every unknown is false. A synthetic loopback harness can exercise paths while live admission is disabled. A failed test names the missing capability, for example “English voice missing” or “Tamil → English pack needs setup”. Never advertise a half-working pair.

| Stage | First candidate | Required proof |
| --- | --- | --- |
| Input | Existing 16 kHz PCM16 taps plus Silero or equivalent local endpointing | Both isolated directions, onset preservation and no synthetic feedback |
| Recognition | [TinyASR](https://github.com/dkaraush/tinyasr) WASM, fixed language per side | Load the English and Tamil bundles together, validate the ABI, sample rate, final transcript and reset on native speakers |
| Translation | [Chrome Translator](https://developer.chrome.com/docs/ai/translator-api) in the extension document, one instance per ordered pair | Explicit setup gesture where required, then available in both directions, successful offline creation and warm translation after restart |
| Customer speech | [Indic Tiny TTS](https://huggingface.co/spaces/sulabhkatiyar/indic-tiny-tts) Tamil, ONNX Runtime Web CPU | Real frontend, finite PCM, intelligible speech, bounded length, latency and memory |
| Owner speech | Evaluate a small English ONNX voice such as Piper with packaged WASM phonemization | Independently verify text frontend, declared rate, signal and concurrent residency. Currently unproven |

A built-in voice that plays only to system speakers cannot feed the customer's audio track or enforce the owner's final render gate. A browser recognizer that can only open the default microphone cannot isolate incoming audio. Never use a cloud-capable recognition default. A later IndicTrans2 WASM adapter must port the tokenizer, preprocessing, decoding and postprocessing in [translation.py](../../scripts/local/translation.py) and pass parity fixtures. It is a separately selected route, never an opportunistic retry. Keep WebGPU optional until measured against WASM on the same device, including device loss.

## 4. Ownership and boundaries

```text
WhatsApp MAIN  page bridge + AudioWorklet + two output gates
                   ↕ bounded window messages
isolated relay     schema, active document and credit checks
                   ↕ Chrome runtime Port
MV3 worker         one owner, routing and revocation only
                   ↕ Chrome runtime Port
extension tab      user intent, pack transaction, scheduler, MT, health
                   ↕ transferable ArrayBuffers
dedicated workers  VAD and ASR per side, PCM synthesis per target
```

Use the current [manifest](../../extension/manifest.json), [page](../../extension/page.js), [relay](../../extension/relay.js) and [worker](../../extension/background.js) as integration references. Generate a separate manifest with a distinct identity. Exclude hosted setup, credentials, gateway connection code, remote resources, broad host grants and externally connectable handlers. Limit injection to the existing WhatsApp scope. Never inject both variants into one tab. A shared MAIN bridge occupancy check must refuse a second hook. Require a dedicated, controlled profile with only this extension. A MAIN marker cannot exclude an already attached legacy relay. Use a distinct protocol namespace. In future compatible builds claim the marker before enabling either hook or relay. Migration requires disabling the previous variant and reloading every host document. Without verifiable exclusion, mixed installations remain unsupported.

The extension tab owns start and stop. Require an explicit action there for a displayed pair and selected connected call. The WhatsApp overlay may request stop and show status. Never accept start, model installation, permission changes or profile selection from page messages. Render any future captions only in extension-owned UI. Do not persist or restore call intent through Chrome session storage. Popouts are views only. Ambiguous source ownership, navigation or a second active call revokes the lease.

The service worker may disappear. Do not keep models or the sole safety timer there. A visible tab exposes activation, pack progress, diagnostics and recovery. It can still freeze, become hidden or be discarded. Qualify background operation while WhatsApp is foregrounded. An offscreen document adds lifecycle and activation constraints. Reconsider only after proving equivalent controls, justified offscreen reasons and the same recovery suite.

**Trust model.** MAIN and same-origin scripts can see and imitate the page bus. Session IDs reject accidents and stale work. They cannot authenticate WhatsApp. Treat the host as trusted for unavoidable audio handling and untrusted for extension privileges. The isolation claim covers the interpreter implementation under normal host operation. It cannot guarantee secrecy against a compromised page, OS, browser, or another extension. Validate sender extension ID, document ID, tab, top frame, origin and port purpose before assigning roles. The controller must be the exact packaged extension URL. Reject unknown fields, oversized messages and unbound acknowledgements. Keep the model and worker APIs unreachable from MAIN.

## 5. Lifecycle and audio safety

```text
ORDINARY → PREPARING → READY → ARMING → ACTIVE
                ↘        ↘        ↘       ↓
                       REVOKING → ORDINARY or RECOVERY_REQUIRED
```

- **ORDINARY / PREPARING.** Ordinary audio remains primary. Prepare with synthetic fixtures only. No live PCM enters the model queues. Bind a single controller using an exclusive origin Web Lock plus worker arbitration. A duplicate controller is refused. No host call ID is a durable identity. Before ARM, journal an unresolved grant in extension storage under the exclusive lock. Store only a random fence token, never a call ID or authority to resume. A new controller or restarted broker must prove all previous sinks disarmed and drained, or establish independent real-time expiry plus a measured bound on native audio tails. If proof is missing, require complete host teardown and a clean restart. A released lock alone proves nothing about a surviving graph.
- **READY.** Both directions are warm. An operator action binds the controller incarnation, broker incarnation, host tab, frame and document, call epoch, graph IDs and fresh generation. Freeze the warmed Translator instances. No creation after ARM. Send ARM to the bound relay. Verify the current call, authoritative mute state, working audio clock, output tracks and clean queues. No switched gain yet.
- **ARMING.** The controller issues a short-lived COMMIT for that exact ARM. Each graph swaps gains at its own render boundary under a prearmed expiring gate and acknowledges the applied generation. Two contexts cannot commit atomically. Permit at most 250 ms of observed skew between acknowledgements within the common COMMIT deadline. Until both arrive, allow no synthetic render or inference on live media. Warn that speech may be lost while switching. On timeout revoke both. A partition may leave one graph switched until its original lease expires. Mark active only on matching acknowledgements. A lost acknowledgement expires the gate. Stale commits cannot reactivate an expired or revoked generation.
- **ACTIVE.** Renew only on fresh round trips through the controller and audio path, with advancing capture and render cursors, healthy queues and no overdue job. Track idle, running with fixed deadline, and completed workers separately. A running job cannot extend its own deadline. Keep blocking kernels off the health path. Proposed lease 1.5 s, renewal every 300 ms, at most one outstanding challenge. Each challenge is issued by the audio side and carries a fixed expiry on a proven independent monotonic timebase. Delayed responses cannot extend it past that expiry. Other port traffic cannot renew it. Use a separate controller watchdog for suspended render clocks. Verify timing while hidden. A browser unable to meet this contract fails preflight.
- **REVOKING.** Invalidate acceptance first. Block new output, cancel scheduled audio and reset worklets, resamplers, model streams, queues, captions and credits. Abort jobs, terminate unresponsive workers and discard late results. Explicitly disclose before activation that failure returns ordinary, potentially untranslated speech to the call. Require both participants to agree to this behavior. Restore the ordinary route respecting WhatsApp mute, track enabled state and device selection. Never force microphone unmute. Any mute, unreadable mute, device replacement, stop, call change, controller loss, transport gap, expiry, engine exception or memory fault stops interpretation in both directions. Restart requires a new action. No replay.
- **RECOVERY_REQUIRED.** If the ordinary route cannot be verified, display an explicit audio failure and instructions to reconnect the device or rejoin the call. Do not assert that speech was restored. Keep the route disqualified until reproduced and fixed.

The current `openMixer` replaces a track with a MediaStreamDestination. Its gain controls and relay timeout alone cannot restore audio when its AudioContext is dead. Prototype an audio-thread gate with default ordinary pass-through and no synthetic output when expired. Place the final gate downstream of every queued voice, including already scheduled buffers. For context suspension, closure or device loss prove an independent path to the actual sender, for example a tested raw-track handback with preserved mute and teardown semantics. If no safe binding exists, stop the live project at loopback. Never blindly replace arbitrary peer senders. Total renderer freeze has no software hard real-time guarantee. A render frame counter can pause during suspension. Require either a final gate time source that advances through suspension with a reliable discontinuity check, or an independent interlock that prevents native resume before reset and fresh authorization. Test resume with old queued speech and the controller still frozen. Neither mechanism is established on this host. Previously rendered samples in native buffers cannot be recalled. Measure the tail. On wake, reject stale generations before rendering any backlog. Measure actual remote audio with a second local test peer.

### Failure reproduced on the baseline

Run `node test/offline/mixer-probe.mjs` with the same global Playwright and Chromium setup as the extension suite. The [diagnostic](../../test/offline/mixer-probe.mjs) uses the repository's loopback stand-in and actual page bridge. It samples the outgoing track from a second context with a synthetic 500 Hz microphone and a 1,500 Hz voice. A successful process exit means the observation completed. Inspect the two failure flags.

Two Linux Chromium 161.0.8219.4 runs agreed. During 1.8 s of suspension the mixer clock advanced zero seconds. After resume the prior voice tone returned at amplitude 0.40. In a separate suspension, switching off left microphone amplitude at zero in the 400 ms observation window. Resuming restored 0.30. This reproduces the baseline dependency. There was no offline gate installed. It establishes neither a real WhatsApp failure rate nor a fix.

**First prototype to falsify.** Keep the physical microphone track as the stream returned to the host. In the stand-in, test whether the host consumes that exact track through an identifiable Web Audio source before the encoder. If so, split there into a native dry gain and a parallel synthetic branch. Keep ordinary speech independent of any extension-created context and of the synthetic processor. A processor exception produces silence on its branch, so never put it in series with the sole ordinary path. Schedule a return to dry gain ahead of every temporary attenuation and cap synthetic output at the same boundary. Never override host mute. Remove hooks on teardown and verify the physical track stops. Do not assume the host provides this insertion point. An opaque encoder or a second unaccounted connection invalidates the design.

This isolates loss of an extension mixer. It still cannot handle a frozen host clock by itself. Reject the prototype if the old branch can emit even one new stale block on wake, if ordinary and synthetic speech leak together, or if restoring speech requires a fresh microphone request. Compare against an unmodified host in each fault. When the host itself stops processing audio, require no additional outage after host recovery and no stale output. Measure the first resumed blocks individually. A steady-state median can miss a short leak. A synthetic result cannot substitute for verifying the actual host topology.

## 6. Media contract and bounded scheduling

Scope every packet to `(controller, broker, tab, frame, document, epoch, graph, generation, direction)`. Stamp the binding in the producing worklet. A delayed frame must never inherit a new binding in the relay. Use fresh independent incarnation IDs after restart. Assign monotonically increasing frame sequences at capture and utterance IDs at endpointing. The binding fixes source, target and destination. Owner speech goes only to the customer's outgoing mix. Customer speech goes only to the owner's listening mix. Acknowledgements must match the bound destination and outstanding ID. Check the generation again at the final render gate.

| Message | Payload and action |
| --- | --- |
| FRAME | Sequence, first input sample index, 640 mono PCM16 samples at 16 kHz. Exact 1,280 bytes. Reject a partial frame, missing index or unsupported format. |
| CREDIT | Cumulative highest consumed sequence, issued only after the bounded input stage consumes the frame. Duplicate acknowledgements return no extra capacity. |
| FINAL | One immutable ASR result per utterance. Keep text in the extension. Dispatch translation exactly once. |
| VOICE | Utterance, chunk index, declared rate, final bit and bounded PCM16. Normalize once to 24 kHz in the adapter. Exactly 960 samples per chunk except a shorter final chunk. One contiguous stream per destination. |
| STARTED / ENDED | First rendered sample and final local drain for the exact turn. A callback on scheduling is insufficient. Local drain cannot prove remote receipt. |
| REVOKE | Idempotent and higher priority than data. Silence synthetic output at the final gate. Reject all later packets for this generation. |

Use fixed-size worklet rings and transferable buffers inside the extension. Existing JSON ports require a bounded representation such as base64 across the relay. Budget both directions at 50 input messages/s total, 64,000 raw bytes/s, 85,400 base64 characters/s before envelopes. Cap each input direction at eight unacknowledged frames **from the worklet**, including queued transport, or 320 ms. No unbounded postMessage before credit. Maintain separate contiguous accepted and consumed watermarks at every receiver. Advance acceptance synchronously before enqueue. Drop duplicates even while the original awaits consumption. Return credit only for irreversible consumption through a contiguous prefix. Reject acknowledgements beyond sent data. Control bypasses application queues but cannot overtake posted browser tasks. Local gate expiry remains mandatory. A gap, exhausted window or invalid sequence revokes the session. Do not splice surviving audio across a gap.

Initial VAD settings are 320 ms preroll and 640 ms trailing quiet. Reblock 40 ms transport frames into 32 ms windows with an exact sample cursor. Bound a continuous utterance to 12 seconds including preroll. Run bounded VAD independently of ASR. Reaching the cap without an endpoint or filling an already occupied waiting slot revokes without speaking a prefix. Buffer one active utterance and at most one waiting final per side. Allow one preparation slot and one playback slot per direction. The waiting slot holds an endpointed input, before ASR. Preparation owns a complete final utterance through ASR, MT and full synthesis. Free preparation on confirmed STARTED. While the current utterance plays, prepare at most one successor. Hold all successor PCM in the extension until the previous ENDED is confirmed. The successor inherits its own original deadline. Never queue two voices in the page. Purge all three slots on revoke, including prepared but unsent results. Use independent streams and fair round-robin arbitration for shared kernels, with oldest ready direction first on ties. No speculative synthesis or cross-call cache. Keep analytical queue bounds separate from model memory.

Limit synthesized output to 12 seconds per turn. Transfer 40 ms chunks with at most eight outstanding per listener, replenish on consumption, and retain only the current playback source plus the bounded successor in the extension. Bound predicted allocations before decoder expansion and cap generated token count. An overrun is an explicit failed turn and revocation. Do not truncate and speak a prefix. Preserve FIFO per listener, with no global interspeaker order. During overlapping speech continue both captures. A brief acknowledgement never automatically cancels another person's translation. Use a headset. Retain a bounded volatile reference ring of the last two seconds of each actually rendered output. Compare delayed, resampled reference and capture with normalized correlation over candidate delays. Calibrate against gain changes, short replies and double talk. On strong unresolved leakage stop and indicate feedback risk. Never discard a reply by text similarity. Fail qualification if echo and genuine replies cannot be distinguished on the tested topology. Reject the device configuration if repeated synthetic speech re-enters ASR. Manual stop is authoritative.

**Safety argument.** One exclusive grant binds a single input to a single destination. Each stage accepts the next contiguous index once and only a current generation can render. By induction, duplicate delivery cannot schedule the same chunk twice. Revocation invalidates all outstanding work independent of completion order. This gives at-most-once local playback under the stated trust assumptions. No exactly-once remote delivery is claimed. For liveness every wait must complete or expire. Credits bound memory under stalls, but do not imply useful throughput.

## 7. Installation and reproducibility

1. Ship one audited package. Generate a catalog of permitted graph, tokenizer, dictionary and configuration files with exact byte lengths, SHA-256 hashes, language, sample rate, frontend ABI and compatible runtime revision. Package all JS, workers, worklets and executable WASM. Start with one WASM thread per worker and no dependency on cross-origin isolation. Supply pinned ORT bytes directly through its WASM configuration. Test the actual packaged loader under the [extension CSP](https://developer.chrome.com/docs/extensions/reference/manifest/content-security-policy) with `script-src 'self' 'wasm-unsafe-eval'`, `worker-src 'self'`, `object-src 'none'` and `connect-src 'none'`. Audit MAIN separately under host policy.
2. With no call active, accept data files from a user file picker. Under an exclusive installation lock check estimated quota for staging plus the retained revision. Reject unknown names, excess lengths, duplicates and references outside the catalog. Stream to a fresh [OPFS](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system) directory while hashing. Recheck stored bytes before parsing. No imported code, custom operators or arbitrary graph URLs.
3. Warm both routes with known fixtures. Publish a single active revision pointer via an IndexedDB transaction only after all files pass. Keep the previous verified revision. Never mutate an active directory. Readers hold a shared lock through teardown. On startup verify again, discard orphan staging and offer explicit rollback if the pointer is invalid. A database transaction cannot make OPFS writes atomic. Test power loss between the two stores. Quota loss or eviction disables the pair.
4. Chrome manages Translator packs independently. Use explicit setup actions for each download, outside a call. Record browser build, availability and fixture results. Treat the model revision as unknown unless reported. Require both directions already available before creating live instances. Recheck after a full restart with download traffic blocked. Invalidate qualification on a browser, hardware, runtime, asset or fixture change. If Chrome can start an implicit download during inference and it cannot be prevented, exclude this adapter from strict offline mode.
5. Persist only settings, catalog state and local qualification results. No PCM, transcripts, generated speech, customer identifiers or per-call logs on disk. Disable debug logging for real inputs. Release buffers, close translators and terminate workers on teardown. Browser memory reclamation and OS swap preclude a secure-erasure claim.

## 8. Capacity and deadlines

Let λᵢ be admitted turns per second in direction i. Let Sᵢᵣ be busy seconds per turn on serialized resource r, measured under simultaneous load. Include continuous capture and VAD as baseline utilization bᵣ. A necessary steady-state condition for serving every turn without shedding is

```text
ρᵣ = bᵣ + Σᵢ λᵢ E[Sᵢᵣ] < 1
ρplay,i = λᵢ E[rendered durationᵢ] < 1
```

Use 0.70 as an initial ceiling for shared compute utilization. Measure correlation and bursts separately. An illustrative symmetric voice taking 609 ms to produce 2.091 s, once every four seconds on each side, loads a serial synthesizer to 30.5% and each listener to 52.3%. At one turn every two seconds per side, synthesis still fits at 60.9% while each listener needs 104.6% of wall time. The English numbers here are hypothetical. Sustained overload requires stopping or changing the interaction. A larger queue only delays failure.

| Bounded storage | Raw payload maximum |
| --- | ---: |
| Two input credit windows | 2 × 8 × 1,280 = 20,480 bytes |
| Active and waiting input on both sides | 2 × 2 × 12 × 32,000 = 1,536,000 bytes |
| Playing and prepared output per listener | 2 × 2 × 12 × 48,000 = 2,304,000 bytes |
| Two mono PCM16 echo references at 24 kHz | 2 × 2 × 48,000 = 192,000 bytes |
| Two output credit windows | 2 × 8 × 1,920 = 30,720 bytes |

These are payload budgets. Separately measure in-flight inference inputs, float buffers, model arenas, graph load peaks, tokenizer state, browser MT processes, duplicated messages and resampling. Report peak process-tree memory above an idle call and absolute free memory, paging, CPU, thermal throttling and audio underruns. Disk size cannot predict resident memory.

Measure from the last voiced input sample to the first corresponding non-silent output sample at the local gate. Track endpointing, transfers and queueing including previous playout, recognition, translation, synthesis and output buffering separately. An initial allocation in milliseconds is 640 + 200 + 350 + 350 + 800 + 160 = 2,500. Require joint p95 ≤ 2.5 s in each direction on the reference workload. Summing stage percentiles would be invalid. Also measure onset-to-output and end-to-drain so long utterances are visible.

- Timestamp at capture using sample indices mapped to a monotonic clock. Exchange clock bounds on arm and track drift. Charge uncertainty against the deadline. Reject discontinuities, freeze or an unbounded mapping. Preserve the original deadline across hops.
- Before first output, expire at 3.5 s after the last voiced sample, including endpointing and waiting. Enforce again at the final gate. After start require continuous render through the declared length, with at most one extra output window for drain acknowledgement. Underflow or missing acknowledgement revokes. Never replay an ambiguous turn. Report partial output explicitly.
- Bound setup and warm-up to 60 s after assets are present, ARM and COMMIT to 1 s each. Expire unanswered control transitions locally. The audio lease remains the tighter bound where applicable. Separate capture and control from blocking inference. Use independent workers per direction for long kernels. Terminate a stuck worker from outside it. A timeout promise cannot preempt WASM. If Chrome MT cannot cancel, fence the result, destroy the instance and require fresh preparation.

### Scheduling decision and reproducible counterexample

Run `node --test test/offline/schedule.test.mjs`. The [event model](../../test/offline/schedule.test.mjs) advances to endpoint, preparation completion, playback start, drain acknowledgement or deadline, whichever occurs first. At equality expiry wins. A slot released at an endpoint is reusable immediately. Capacity violations terminate the trace. Each listener is modeled separately.

Let E be the last voiced instant, P preparation including transfer overhead, B initial output buffering, L playback length and A drain acknowledgement delay. Let S be first rendered speech and D confirmed drain. For a healthy trace with immediate STARTED delivery and no contention beyond the supplied durations,

```text
serial:    S[i] = max(E[i] + 640, D[i−1]) + P[i] + B
lookahead: S[i] = max(max(E[i] + 640, S[i−1]) + P[i], D[i−1]) + B
both:      D[i] = S[i] + L[i] + A[i]     S[0] = D[0] = −∞
```

For constant durations the minimum sustainable periods are P + B + L + A and max(P, L + A) + B respectively. Require margin for real jitter. In the second recurrence each predecessor constraint is monotone, and preparation can start no later than the serial schedule since S ≤ D. Induction gives no later starts for identical service times on admitted traces. Overlap could still slow the real kernel through contention or increase paging. Benchmark under simultaneous load.

With P = 1,700 ms, B = 160 ms, L = 2,091 ms and A = 160 ms, serial service needs 4,111 ms per reply. At four-second intervals latency grows by 111 ms each turn. Turn ten starts at 3,499 ms and turn eleven expires. Bounded overlap needs 2,411 ms per reply in steady state and starts all 1,800 modeled replies at 2,500 ms latency. At two-second intervals even overlap expires on turn four. The only measured input here is rounded Tamil clip length. These are synthetic counterexamples, not laptop performance estimates.

**Leave room for variation.** In the same four-second trace, adding 200 ms to preparation on the first ten turns of each hundred raises nearest-rank p95 to 2,700 ms. Lowering ordinary preparation to 1,500 ms restores 2,500 ms p95 in that scenario. Use 1,500 ms as the initial engineering target for preparation. Reserve 200 ms of the original allocation for variation. Validate against real correlated traces in both directions before adjusting the target. Profile the slowest stage under contention first. Reuse warmed sessions and buffers, then evaluate incremental ASR during speech with final-only text commitment. Compare transcript quality and endpoint stability against whole-turn recognition before accepting a speedup.

The extra PCM budget is 1,152,000 bytes across both listeners. Avoid duplicating model sessions for lookahead. Compare identical recorded synthetic timing traces with the optimization enabled and disabled. Measure actual STARTED delivery lag, extra work discarded on stop, peak memory and underruns. Reject overlap on any machine where tail latency worsens or memory pressure breaks capture. The model leaves worker contention, control races, audible onset detection and browser scheduling to integration tests.

## 9. Experiments in dependency order

Each step can disprove the design. Keep a dedicated test build with live activation absent until every gate passes. The mixer diagnostic and scheduling model are initial test assets. The remaining paths below are proposed additions.

| Step | Deliverable | Pass condition or decision |
| --- | --- | --- |
| A · Audio safety | `test/offline/peer` with distinct pilot signals, mocked WhatsApp WASM topology, mute and graph instrumentation. Prototype `extension/offline/gate` | First establish ordinary routing and independent recovery. If a dead mixer strands a live microphone, stop live integration. A generic WebRTC demo cannot qualify the [observed host path](../EXTENSION.md). |
| B · Pair feasibility, parallel with A | `extension/offline/controller`, catalog importer and worker adapters. Start with English PCM, real Tamil frontend, then both ASRs and MT | Restart offline from a cleanly provisioned profile. Translate previously unseen synthetic clips in both directions concurrently to the intended tracks. No hardcoded token IDs or pre-rendered answers. Reject any missing leg. |
| C · Protocol | `test/offline/model` executable transition system and `extension/offline/protocol` reducers | Compare implementation traces with the model. Require no invariant violation and bounded shutdown. Replay minimized failures as regression fixtures. |
| D · Integration | Separate offline build target, isolated relay, controller UI and pack diagnostics | Inspect emitted manifest and dependency graph. Run Chromium automation with browser and OS network observation. Prove that the existing desktop and hosted suites still pass unchanged. |
| E · Qualification | Versioned, synthetic trace reports and consenting listener evaluations | Publish results by hardware, pair and direction. Keep unsupported profiles disabled. Require a fresh decision before enabling live use. |

### Model and fault injection

Use a deterministic event queue ordered by simulated time and explicit tie permutation. State includes owners, graph incarnations, leases, mute observations, next sequence, outstanding credits, queue lengths, job deadlines and each sink's rendered prefix. Model two contenders, two directions, two generations, two chunks and a one-credit window first. Enumerate reachable states through two activations and one injected failure per trace, collapsing equivalent IDs and advancing time to the next boundary. Check every prefix. Then run seeded randomized traces with production bounds, burst loss and arbitrary worker ordering. Save seed, event trace, failing predicate and shortest reproducer. Bounded search gives evidence only within its bounds.

| Fault family | Required observation |
| --- | --- |
| Duplicate or delayed COMMIT, reordered data, lost drain acknowledgement, restart after mute | At most one owner, no repeated sample, no stale grant, bounded credits, no automatic resume |
| Close controller, kill broker, stall one worker, freeze page, suspend mixer, unplug device, sleep and resume | Measure both physical routes independently. Verify expiry, preserved user mute, absence of synthetic backlog and actual ordinary recovery. Record which failures require a rejoin. |
| Two tabs, duplicate controller, popup takeover, navigation, old online build installed before or after offline | No dual capture or cross-call speech. Refuse incompatible environments before capture. |
| Corrupt final byte, interrupt import at each write and commit, exhaust quota, evict one direction, change Chrome build | Only a complete verified revision can enter READY. No silent fetching. |
| Silence, clipped starts, background TV, 12 s boundary, fast replies, simultaneous speakers, slow forward and short reverse, delayed echo | No phantom turn, silent omission, reversed route or feedback cycle. On overload signal the gap and stop within bounds. |
| Disconnect Internet, deny DNS and sockets, force MT pack loss | Synthetic routes work fully offline or explicitly refuse. Observe browser-managed traffic outside extension CSP. Separately test a networked host with inference endpoints denied. |

### Qualification workload

Start with 8 GB and 16 GB Windows laptops using integrated graphics and CPU WASM. Record exact CPU, power mode, Chrome stable build, pack hashes, audio devices and OS. Repeat on Linux for regression. Use three cold restarts, 30 minutes of simultaneous use and a two-hour soak per candidate. Test hidden controller, battery saver and competing tabs. Run the same trace against ordinary audio for baseline drift.

For each direction use at least 200 held-out turns from at least ten speakers across accents, distances, noise and code-switching. Include questions, negation, interruptions, short confirmations, names and out-of-domain speech. Use independent bilingual listeners with blinded reference comparisons and adjudicate disagreement. Score recognition error, preserved meaning, intelligibility and turn-taking separately. Initial proposed gates are ≥95% meaning preserved and ≥95% intelligible per direction, with no observed critical meaning reversal. Report counts and speaker-clustered uncertainty. Zero observed failures cannot guarantee future correctness.

Use one turn per side every four seconds with staggered and simultaneous starts for the reference load, then accelerate to saturation. Record p50/p95/p99, offered, completed, late, abandoned, interrupted and partial turns, maximum queue depth and deadline misses. Count missing outputs as failures in the offered-turn denominator and as infinite start latency. Require ≥99% on-time completion under reference load, zero wrong-route or stale outputs and no unbounded memory growth. Report overload separately. Never average a failing direction into a passing pair. All thresholds are proposals pending measurement.

## 10. Alternatives and exit

- **Browser-native APIs throughout.** Revisit when the installed browser can prove isolated local PCM input and routable output for both languages. Default speaker playback cannot implement the outgoing mix.
- **Existing local gateway.** Retain as a separate operator choice. It needs a helper process and the current hybrid route still uses remote synthesis.
- **Large end-to-end speech models or voice cloning.** Reconsider with reproducible simultaneous CPU measurements, deterministic routing, cancellation and bounded residency on the same laptops. Voice identity is unnecessary for this experiment.
- **Push-to-talk.** If playback occupancy repeatedly defeats conversational mode, evaluate explicit alternating turns under a separate decision. This changes interaction and still requires safe recovery.

Rollback disables the offline variant, closes the controller and reloads affected host documents after the call ends. Revalidate ordinary calling before enabling another variant. Never switch inference providers mid-call. A failed feasibility gate leaves the offline harness available for engineering work only.

## 11. Adversarial review record

Sol reviewed the baseline and then challenged §§1–6 of the draft. Its recommendation was **block live release**. The following changes address specification gaps. Implementation evidence is outstanding.

| Counterexample | Decision after review | Decisive test |
| --- | --- | --- |
| Controller dies, its Web Lock releases, the old graph keeps playing | Fence ownership across crashes, require disarm or bounded expiry before regrant | Race two controllers with one frozen host and verify both sinks |
| Render time stops, then old speech resumes before revoke | Independent expiry or resume interlock is mandatory. No safe implementation established | Freeze with nonempty queues and resume audio before JS |
| Only one graph receives COMMIT | Bound asymmetric switching, acknowledge each gate, prohibit early synthesis | Lose the second ACK and verify both leases expire |
| Same frame arrives twice before consumption | Keep independent acceptance and consumption cursors | Delay consumption, duplicate the frame, then duplicate its credit |
| A port stays healthy during a stuck model invocation | Isolate ingress and enforce absolute job deadlines | Hang synthesis and keep capture running in both directions |
| Legacy relay observes MAIN traffic | Dedicated profile and separate build, no mixed-profile support | Test both install orders and an already-open call document |
| Synthetic output triggers the opposite recognizer | Playback reference and hardware qualification | Compare a delayed echo with a genuine short overlapping answer |

The first engineering decision depends on the dead-mixer test in step A. The [existing page tests](../../test/extension/page/page.test.mjs) exercise resumable playback. Preserve that behavior for the existing build and assert the opposite for offline generations. If the host cannot provide a safe handback, retain synthetic loopback only regardless of model quality.
