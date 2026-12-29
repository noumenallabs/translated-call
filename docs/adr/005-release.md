# ADR 005 · Separate cost control from release approval

**Status** Operational policy accepted. Commercial release pending.

## Decision

Release one workstation and one reviewed pair at a time. Engine availability, accounting, consent and translation accuracy are independent checks. Passing a transport test establishes that messages move through the gateway. It cannot establish the meaning of an utterance or what a customer hears over a phone.

### Usage and spending

The local gateway tracks estimated Sarvam cost in INR and Google cost in USD. Keep the native units. Prices and assumptions live in `src/prices.ts`. Refresh them against the account plan before comparing providers. Include cached input, repeated model context, audio output, transcript estimates, and retries. A spoken minute is different from an elapsed call minute. Report both, plus total provider spend per completed call and compute cost for the workstation.

Optional CALL_LIMIT_INR and CALL_LIMIT_USD are positive amounts. Any configured threshold stops translation for the linked call when reported estimated usage reaches it. A recognized parent ID carries both totals across language changes, engine changes and socket reconnects. Late usage from a prior session also reaches the active linked session. An already exhausted linked start is refused before streams open. A new unrelated call has a separate total.

These controls are advisory against the actual invoice. A response may be billable before its usage arrives. Missing usage, rounding, pricing changes, taxes, an evicted parent ID or a process restart can make the estimate incomplete. They do not provide durable monthly limits or tenant authorization. Set provider quotas separately. Unset thresholds preserve uncapped behavior. A hard guarantee would require a durable reservation ledger and conservative preauthorization before every request.

### Privacy and consent

The extension starts with translation off. There is no automated spoken disclosure. The operator must obtain authorization from participants before switching on or changing processors. Explain the selected route in a language the customer understands. Declining must leave an ordinary call available. Review WhatsApp terms, provider agreements, retention settings and regional requirements. A key alone establishes none of these.

Keep credentials on the gateway. Exclude raw speech, names, payment information, transcript text, connection URLs and raw provider exceptions from diagnostics. Review technical logs and metrics before transmitting them. Retain no evaluation recordings without purpose-specific consent, an owner and a deletion date. Use fixed synthetic fixtures for automated testing.

## Release evidence

| Check | Evidence and decision |
| --- | --- |
| Reproducible build | Clean dependency install, TypeScript, Node tests, Chromium extension tests, pinned local asset verification and offline hybrid smoke test all pass. Investigate timing failures under representative contention. |
| Correct routing | Observe both directions on fake endpoints. Count provider requests for silence, speech, pause, stop, replay, competing calls, disconnect, delayed setup, quota refusal and linked spending stops. Reject unexpected destinations or charges. |
| Accuracy | Independent native reviewers score both directions on held-out noisy, quiet, code-switched and overlapping speech. Include names, dialects, numbers, units, cancellations and contradictory instructions. Record refusals and omissions alongside wrong output. Escalate any material error before expanding the affected pair. |
| Playback | Measure from end of source speech to first audible translated sound and to final audio. Compare median and p95 by direction and engine. Include capture, endpointing, queueing, network and WhatsApp playback. Verify mute, headset changes, speaker echo and ordinary-voice recovery. |
| Economics | Compare equivalent completed calls with the existing Sarvam baseline. Check provider billing exports against estimated totals. Agree an acceptable error tolerance, latency target and operating budget before the pilot. |
| Distribution | Document model revisions, licenses, corresponding-source obligations, privacy review and approved deployment scope. Verify the extension and gateway revisions match. |

Provider validation and end-to-end human evaluation require separate authorization and budget. Offline CI must never use paid endpoints. Do not treat an earlier sample or a synthetic regression set as sign-off.

## Incident response

Turn off translation on unexplained charges, unintended disclosure, stale speech or a material mistranslation. Confirm ordinary audio is restored. Preserve only redacted technical evidence and record the engine, direction, build revision and affected language. End active sessions before replacing workers, keys or policies. Restart in the previous approved mode after consent. Re-run the failed scenario and the offline suites before re-enabling the affected route. Review usage separately at the provider since restarting clears local totals.
