# Implementation plan for reliable, cost-controlled WhatsApp translation

Experimental: for `npm run start:engines`, see the [two-engine desktop decisions](adr/README.md). This mode offers Economy with local recognition and translation plus Sarvam voice, and Premium with Gemini Live 1. Its provider and spending policies differ from the original deployment.

**Status** · Approved to build by Hemanth, 28 Dec 2026, starting from main at `a8e428e`. The changes below have not shipped. PR numbers below are steps in this plan, not GitHub numbers.

**Decisions that override anything older**

- What the vendors return is spoken. No step checks, holds or rewrites a line for its numbers or meaning.
- No spending cap for now. Costs are recorded, and nothing is refused for money.
- Gemini stays as the backup.
- A target of zero serious translation mistakes is not a release gate.

**First release** · One shop workstation, one approved language pair, Sarvam first with Gemini kept as the backup, normal WhatsApp calls. Prove that a failure cannot strand the speakers, replay stale audio or retry paid work without limit. Defer new providers until we can compare them on equal terms.

## 1. Architecture decision

Keep the extension, a single local Node process and one persistent WebSocket per active translated call. WhatsApp already transports the call. A LiveKit room would require the customer to join a second call. The useful ideas from the reference archive are separate session management, independent media and caption events, explicit usage accounting and configurable compatibility rules. Its OpenAPI file and client bundle establish interfaces. They do not demonstrate production latency, routing, costs or server implementation. Implement our own contracts.

```text
WhatsApp tab or pop-out
  page.js       capture, mute, mix, play, restore ordinary voice
  relay.js      validate page events and forward only allowed messages
  background.js bind tab to call, negotiate version, reconnect, discard stale events
  popup.js      display state, captions, cost and recovery actions
       │
       │ existing ws://127.0.0.1:8080/ws
       ▼
  server.ts     validate messages, enforce origin, create session
  CallSession   own call lifecycle and cancel work
       ├── owner stream    → recognition → line assembly → translation → customer voice
       ├── customer stream → recognition → line assembly → translation → owner voice
       ├── caption events  → optional reverse translation
       └── shared across sessions in this process
           ├── policy by account, operation and model
           ├── usage records and reconciliation
           └── provider health and aggregate measurements
```

Keep provider credentials on the workstation. Preserve the loopback, extension origin and proxy checks. An origin check alone cannot authenticate a local program. For a hosted deployment, add authenticated access and server-held keys before accepting remote traffic. Never expose the local server by changing its bind address.

### Baseline to preserve

| Existing implementation | Change needed |
|---|---|
| `src/server.ts` validates client JSON with Zod and accepts upgrades on /ws. `session.ready` reports unavailable models and languages. | Negotiate capabilities and validate server events at the extension boundary. |
| `src/session.ts` manages both directions, repeat, echo suppression, cancellation, parent call IDs and in-memory cost totals. | Separate transport lifetime from call lifetime. Give one connection authority over each active call. |
| `src/vendors/sarvam-stt.ts` filters duplicate finals per socket, limits digital silence and adjusts usage using reported audio duration. | Account for each physical stream and bound replay after reconnection. |
| `src/vendors/translator.ts` races a slow primary with a fallback, cancels the loser and handles early insufficient credit. | Record each attempt separately and share failure state across sessions. |
| `src/prices.ts`, `src/metrics.ts` and `test/cost.test.ts` estimate and test costs. | Distinguish estimated, provider-reported and unresolved usage. |
| `extension/background.js` defaults captions on. `CallSession.sayBack` adds a translation for eligible owner lines. | Separate caption display from paid reverse translation. |

Follow [extension rules](EXTENSION.md), [security principles](SECURITY.md) and [rollout gates](SARVAM-ROLLOUT.md). Align conflicting documentation in PR 1. The extension starts translation off. Current product policy passes vendor translations through. Evaluate numbers and negation in tests without silently rewriting prices or adding spoken content.

## 2. Delivery sequence

| PR | Deliverable | Depends on | Primary review |
|---|---|---|---|
| 1 | Baseline simulator and stage measurements | Current main | Audio and test engineering |
| 2 | Versioned session and recovery protocol | 1 | Extension and server |
| 3 | Durable record of usage and cost | 1, integrate with 2 | Server |
| 4 | Provider failure handling | 2, 3 | Server and extension |
| 5 | Optional reverse translation | 2, 3, 4 | Product and extension |
| 6 | Stage routing and quality comparison | 1, 4 | Speech and language reviewers |
| 7 | Compatibility controls and transport experiment | 1, 2 | Extension |
| 8 | Pilot qualification | 1–5 and compatibility checks from 7 | Release owner |

PRs 2 and 3 can proceed together once the event identifiers are agreed. Keep provider experiments and binary transport disabled during the first pilot. Each PR must leave the existing extension usable or explicitly reject an incompatible translation session while preserving ordinary calling.

## 3. PR 1 — Establish the baseline

1. Extend `test/fake-sarvam.ts` with a deterministic clock, per-attempt counters and scripted faults. Inject delays, duplicate finals, partial audio, dropped final frames, response errors and disconnects at each boundary. A network guard must fail the offline suite on any non-loopback request.
2. Add `test/call-scenarios.test.ts` and a seeded scenario runner. Each scenario declares input events, expected playback events, permitted provider requests and final resource counts. On failure print the seed, simulated time and event codes. Use synthetic fixtures only.
3. Extend `src/metrics.ts` and `scripts/measure.ts`. Measure speech end, final transcript, translation completion, first synthesized chunk, first browser playback and cancellation. Use one monotonic clock for each duration. Measure speech end to playback in the browser using correlated input markers. Never subtract a server timestamp from a browser timestamp.
4. Record p50, p95, missed turns, duplicate playback, reconnect time, queue depth, requests by stage, submitted audio seconds, billed units when available and cost per usable turn. Report failed turns separately so dropping slow turns cannot improve the latency score unnoticed.
5. Replace arbitrary diagnostic payloads in `client.debug` with bounded numeric fields and known enums. Seed test content with unique markers and assert none appears in logs, metrics, errors, usage files or CI artifacts.

**Exit** · Save an aggregate baseline per direction and scenario with commit, config, seed and runtime versions. Replay the same inputs after every change. Measure actual audible latency separately on devices. Browser playback is a proxy.

## 4. PR 2 — Session ownership, turns and recovery

Add `src/protocol.ts`, `src/calls/lifecycle.ts` and `src/calls/turns.ts`. Keep `CallSession` as the coordinator. Move one responsibility per commit and run existing tests between moves.

### Proposed wire additions

| Message | Fields and behaviour |
|---|---|
| `session.ready` | Add optional supported protocol versions and features. Preserve existing version, pair, noKey and unavailable fields. |
| `call.start` | Add optional protocol version and random start request ID. Retrying the same start must return the existing active call or a terminal result. |
| `call.accepted` | Return server-issued logical call ID, connection generation, effective pair, selected route and a short-lived opaque resume credential. |
| `call.resume` | Supply credential and last acknowledged input sequence per direction. Rotate credential, invalidate old writer and return current generation. |
| `audio.chunk` | Add generation, direction and monotonic input sequence. Reject duplicates before provider submission. Reject invalid format, oversized frames and sequence jumps beyond the allowed window. |
| `tts.audio` | Add generation, playback ID and chunk index to existing turn and direction fields. Explicit repeat gets a new playback ID. |
| `playback.status` | Browser reports started, completed, interrupted or failed for a playback ID. This confirms local playback only. |
| `usage.updated` | Estimated total, unresolved amount and currency. Preserve v1 cost events for old clients. |
| `notice` | Add stable codes for unavailable route, stale session and required upgrade. Include whether automatic retry is allowed. |

Use additive negotiation first. Old clients continue on v1. Require v2 for resume guarantees. A v2 client talking to an old server must clearly indicate unavailable controls. Keep credentials out of the page, URL, logs and persistent preferences. Use extension session storage only for the minimum recovery state.

### State transitions and race handling

- **Off → starting → active.** Confirm the current tab, known call identity where available, mute state and route before changing microphone routing. Unknown call IDs cannot authorize cross-tab recovery.
- **Active → reconnecting.** Stop sending to the lost connection. Preserve the existing original-voice watchdog. Invalidate queued playback on ownership change. Resume only for a matching live call within a bounded grace period. An expired credential requires an explicit restart.
- **Active → route change.** Advance the generation, cancel work from the old route and drain its playback. Bind each turn to the pair selected when it began. Never send audio to the wrong listener.
- **Any state → off or ended.** Immediately restore the normal audio path respecting WhatsApp mute, stop capture for translation, abort requests, close streams and clear text, PCM, timers and replay buffers. Allow accounting settlement after teardown without reopening audio.
- **Worker restart or two tabs.** Allow one writer per call. Reject late frames from the old generation at both ends. A second call starts off. Never infer identity from repeated words.

Track accepted input sequences separately from provider responses. Bound replay by duration and bytes. If provider acceptance is uncertain, do not automatically repeat a commercial statement. Surface a missed-turn notice and allow a deliberate repeat. Local deduplication cannot promise exactly-once provider billing after an ambiguous network failure.

**Exit** · Test both version combinations, overlapping sockets, revoked credentials, delayed chunks, lost acknowledgements, rapid language changes and identical consecutive utterances. No old audio crosses a call boundary.

## 5. PR 3 — Account for every provider attempt

Create `src/accounting/ledger.ts` and `pricing.ts` under the accounting directory. Reuse the rates and plan selection in `src/prices.ts`. Use a transactional local SQLite store with a schema version and a temporary database in tests. Validate the driver against the minimum Node version in CI. Keep disk work away from the audio callback.

### Data contract

| Record | Required data |
|---|---|
| Operation | Random local call ID, opaque operation ID, direction, stage, purpose, attempt number, model, plan, price version, currency |
| Attempt | Unique attempt ID, state (sent, settled, unresolved), timestamps |
| Usage | Unique settlement event ID, attempt ID, submitted units, reported units if known, estimated amount, adjustment and evidence source |
| Aggregate | Period, currency, settled amount and unresolved amount |

Use integers in millionths of each currency with explicit rounding at the provider billing boundary. Keep INR and USD separate. Exclude customer identifiers, actual WhatsApp IDs, audio, transcript text, prompts, credentials and raw provider responses. Use restrictive local permissions. Propose 30 days of detailed settled records, then retain only daily totals. Keep unresolved records until reconciliation. Review retention before enabling persistence.

### Transaction rules

1. Derive a stable logical operation ID from the internal call, turn, stage and purpose. Allocate a separate attempt for each retry or concurrent fallback. Enforce uniqueness in storage.
2. Record the intent to send before sending. The audio never waits for the record. A duplicate dispatch request returns the existing state.
3. Settle once on a known outcome. Apply later provider corrections as idempotent deltas. Never count both a local estimate and a final provider report as separate charges.
4. Count nothing for work known to be unsent or confirmed uncharged. Mark ambiguous dispatched work unresolved. Restart recovery must preserve it.
5. Reconcile daily aggregates against available provider usage exports. Record a discrepancy when only account totals are available. Do not invent per-turn attribution.

| Stage | What to record and reconcile |
|---|---|
| Speech recognition | Record each physical connection. Include rounding on every reconnect. Reconcile with final audio duration, including downward corrections. Test whether idle connection time is billed. |
| Text translation | Count input using the configured provider's character rules. For chat, record prompt and output tokens. Count the losing request independently if dispatched. |
| Speech synthesis | Record characters per synthesis request. A retry after zero audio is another attempt. Replaying complete cached audio costs no new synthesis. |
| Reverse translation | Use a separate purpose code so its cost can be measured independently. |
| Gemini Live | Keep separate USD reporting, from the usage Google reports for each answer. |

**Exit** · Recording never blocks a call. Compare the existing cost event with ledger totals on every synthetic scenario. Explain differences by rounding, unresolved attempts or explicit corrections. Test process termination before send, after send and during settlement.

## 6. PR 4 — Control provider failures

### Failure policy

Add `src/vendors/health.ts`. Scope health to a configured account alias and endpoint, with an account-wide block on insufficient credit where appropriate. Never put keys into metrics.

| Failure | Action |
|---|---|
| Invalid credentials or permission denied | Disable affected route until configuration changes. Show a setup notice. |
| Insufficient credit | Block applicable account operations including captions and fallback. Require confirmed recovery before reopening. |
| Rate limit | Honor Retry-After. Suppress new attempts on that route during cooldown. |
| Timeouts or transient server failures | Proposed initial policy of three consecutive failures in 30 seconds, then 30 seconds open. Permit one eligible user request as a recovery probe. |
| Slow primary | Keep the existing 1,200 ms default as the control. Start a secondary only with remaining deadline and a healthy route. |
| Synthesis already audible | Never restart automatically mid-sentence. Mark incomplete and offer deliberate repeat. |
| Invalid input or cancellation | No retry. Do not count user cancellations toward provider failure thresholds. |

Limit retries across the entire turn, including nested adapter retries. Start with at most one additional attempt per stage within the original deadline. Never redirect a Sarvam-only call to another company. Test that 100 simulated sessions sharing an outage produce one recovery probe.

**Exit** · No retry storms and no silent fallback to an unapproved route. No spending limit is built. The records from PR 3 show spend, and the provider's own invoice is the authority.

## 7. PR 5 — Keep captions while reducing optional work

1. Split `call.captions` from a new reverse-translation preference. Keep existing behaviour for existing installations during measurement. Trial manual verification on new pilot profiles.
2. Render the existing source and translated text immediately in `extension/popup.js`. Add a per-owner-line action labelled “Translate back”. Explain that this is another translation and cannot confirm what the customer heard.
3. Send `turn.verify` with the active generation and turn ID. Resolve text from a bounded in-memory set of visible owner turns. Reject stale IDs and caller-supplied text. Coalesce repeated clicks into one operation and reuse its result for that turn only.
4. Cancel optional work on call end or route change. Drop late results. A failed verification must never interrupt speech. Keep its errors and cost records separate from live translation.
5. Compare identical seeded calls with verification always, manual and off. Report extra requests, spend, successful turns and time to playback. Require zero reverse calls when disabled and exactly one for repeated taps on one eligible turn.

## 8. PR 6 — Qualify each AI stage independently

Extend existing `SttProvider`, `TranslatorService` and `TtsProvider` interfaces in `src/vendors/types.ts`. Keep Gemini Live as a separate end-to-end pipeline. Add a route resolver keyed by direction, language pair, approved providers, credentials, model capabilities and health. Freeze the chosen route per turn. Extend `session.ready` with effective capabilities and safe reason codes.

- Start with Sarvam recognition, translation and synthesis. Use the existing bakeoff corpus to compare text candidates before changing production routing.
- Add a common audio fixture runner for recognition and synthesis. Compare one variable at a time. Consider Deepgram, Gemini Flash or Cartesia only after checking current language support, consent, pricing and credentials. No automatic production traffic mirroring.
- Include Hindi–English and Hindi–Telugu examples in both directions, code switching, accents, noisy shops, interruptions, repeated amounts, corrections, negation and delivery dates. Human reviewers score meaning and intelligibility separately from latency.
- Preserve the current ban on adding glossaries or inferred commercial content to speech. Use provider language metadata when available. A language mismatch may prompt the owner. Require confirmation before switching.
- Promote a candidate only for the evaluated pair and direction. Record sample size, quality differences, p95 delay, cost per usable turn and failure rate. Keep the approved baseline when evidence is inconclusive.

## 9. PR 7 — Compatibility and transport

**Compatibility first.** Add packaged, versioned capability rules for call detection, mute visibility, microphone replacement, audio interception and pop-out support. Distinguish server liveness from readiness for a particular route. Keep GET / for the existing smoke check. Report detailed readiness over the trusted extension connection without a paid provider probe. When capture or safe routing fails, restore ordinary audio and explain the unavailable capability.

If remote updates become operationally necessary, limit them to disabling packaged features. Validate signature, schema, version, expiry and allowed flags. Reject rollback, unknown fields, scripts and arbitrary URLs. Test corrupt, stale and offline configuration. Fall back to a known safe packaged policy. No remote executable code or external dependency in call startup.

**Separate transport experiment.** Negotiate binary PCM on the local socket only. Specify byte order, direction, generation, stream ID, sequence, sample rate, sample count and maximum length. Validate lengths before allocation, reject malformed frames and cap queued audio by age and bytes. Retain JSON control events and v1 support. Compare CPU, memory, queue age, wire bytes and p95 latency against Base64. Ship only if measurements justify the extra parser. Local encoding changes alone do not reduce billed speech duration.

## 10. PR 8 — Verification and release

### Offline acceptance matrix

| Scenario | Required observation |
|---|---|
| Normal two-way conversation, overlap and short acknowledgements | Correct listener, ordering and language. Preserve deliberate repetitions. |
| 1,000 duplicated finals and overlapping resume attempts | One logical translation per accepted turn. No duplicate playback. Account for any independently dispatched attempts. |
| 100 reconnects with stale events and a second tab | One active writer, no cross-call playback, bounded buffers and no remaining timers after teardown. |
| One hour of synthetic silence, faint speech and background noise | Preserve nonzero speech, existing endpoint tail and idle reconnect tests. Report submitted seconds separately from billed duration. |
| Mute, off, call end and worker restart during each stage | No fresh owner audio submitted while known muted. No new work after off. Ordinary voice respects mute. |
| Mid-call error, invalid audio, provider stall or local server crash | Visible failure state and ordinary voice restored within the existing six-second ceiling for sustained failure. |
| Late refunds, unknown charges, full disk and restart | No double settlement or lost record, and the call goes on. |
| 100 simulated sessions over multiple seeds | No leaked sessions or content crossover. Record peak memory, event-loop delay and unfinished work. This is a stress test, not a production capacity claim. |

Run from a clean checkout on the supported Node version. Follow the existing CI Chromium setup and run the browser groups serially on a shared audio host.

```sh
npm ci
npm run typecheck
npm test
npm run bakeoff:dry
node --test --test-concurrency=1 test/extension/*/*.test.mjs
```

Add deterministic fault cases to normal CI. Run the longer stress matrix on a scheduled job and before release. Publish aggregate results, commit and reproducible seeds only. Keep real-provider commands out of these jobs.

### Pilot gates and rollback

1. **Offline** — Pass the matrix, inspect privacy markers and compare against PR 1. Stop on any unexplained lost turn, duplicate speech or mute violation.
2. **Controlled provider trial** — With explicit spending authorization and verified prices, follow [the Sarvam rollout checklist](SARVAM-ROLLOUT.md). Run matched quiet, noisy and rapid exchanges. Compare provider usage to the ledger. Investigate every unexplained difference.
3. **Real devices** — Start with English–Hindi on a shop laptop and customer phone. Test headset, speakerphone, pop-out, mute, reconnect and mobile network changes. Apply existing proposed gates separately per direction. Require at least 95% correct usable turns counting retries as misses, p95 speech end to first audible translation at most three seconds and zero observed privacy incidents. Record material spoken errors and discuss them; they are not a gate on their own. Repeat qualification for Telugu and every added pair.
4. **Limited pilot** — Enable one workstation and pair. Review daily usage, unresolved charges, fallback frequency, missed turns and latency. Expand only after reviewer sign-off. Record release version, settings, evidence and rollback owner.
5. **Rollback** — Disable experimental routing, optional translation and binary frames independently. Revert extension and server together if version negotiation fails. Preserve the ledger. A broken ledger is reported and never stops a call.

## 11. Call quality

Both come from real calls, and neither is solved by the steps above.

- **Quiet microphone.** On the test laptop the owner's speech has been close to the background noise in the diagnostics, so words get lost or chopped. Parts of `src/vendors/sarvam-stt.ts` count only loud speech (the reconnect after 5 seconds of silence from the service uses RMS 650). Change thresholds only after a test call shows the levels. Tell the owner when the microphone is too quiet to work.
- **The wait before the translation plays.** About 3 seconds from the end of speech on the real service. PR 1 measures each part: the pause that ends a line, the translation and the first sound of the voice. Then shorten the largest part, and compare before and after on the same recordings. A shorter pause cuts sentences sooner, so check for chopped lines.

## 12. What a paying client needs

None of this is in the steps above. Hosting, sign-in, several clients and licences, monitoring, the installer and updates are designed and built separately from the reliability steps.

| Need | What it means | Open question |
|---|---|---|
| Hosting | Keys and vendor calls on our server, not the client's laptop | Which region and provider |
| Sign-in and licences | Each shop has its own account that can be switched off | How clients pay |
| Several clients at once | No shared state between shops; usage kept per shop | Expected number of shops |
| Monitoring and alerts | We learn that calls are failing before the client tells us; counts only, never words | Who is on call |
| Installer and updates | Setup without a terminal; extension and program updated together | Chrome Web Store or direct |
| Security review | Someone independent tests the extension, the server and sign-in | Who does it |
| Call consent | The customer is told that a computer translates and where the words go | Spoken, written in chat, or both |
| Data deletion | Vendors keep nothing, confirmed in writing; a client can have their records removed | Sarvam's retention setting and Google's paid terms |

Uptime cannot be promised beyond that of WhatsApp, the vendors and the shop's internet.

### Later hosted API boundary

Add HTTP endpoints only when serving another client. Proposed contracts are authenticated POST /v1/sessions with an idempotency key, DELETE /v1/sessions/{id} for idempotent closure, GET /v1/usage for authorized aggregate totals and GET /v1/capabilities for allowed routes. Use short-lived scoped access for the media socket, tenant isolation, centralized usage records and server-side credentials. Keep the page outside this trust boundary. Defer room links, transcript history, voice cloning and chat automation to separate product decisions.

**First implementation ticket** · Add a reproducible two-way fixture with a delayed primary, successful fallback, late primary response, verification request and disconnect during playback. Assert the exact provider attempt counts, audible playback count, final cost classification and cleanup state. This single scenario exercises the most important interaction between call quality and cost records before changing runtime behaviour.
