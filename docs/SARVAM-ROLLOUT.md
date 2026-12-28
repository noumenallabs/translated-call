# Sarvam commercial rollout plan

Keep customer traffic off until the gates below have evidence. Start with one language pair. English–Hindi is the suggested first pair because it has a repeatable four-line smoke test. Qualify Telugu and each additional customer language separately.

## Configure the owner's workstation

1. Use the same computer for Chrome and Node 22.18 or later. The extension connects to port 8080 on its own computer. A cloud test server cannot serve a shop owner's local browser through that address.
2. Run `npm ci`. Put the Sarvam key in the ignored local `.env` or inject it securely. Keep the Gemini key if there is one, as the backup, leave mock settings off, and verify account credit, concurrency limits, region, permitted use and zero-day retention with Sarvam. Do not set a retention confirmation flag based only on local settings.
3. Run `npm start` and leave "Use backup translator" off in the popup. (`npm run start:sarvam` turns Gemini off altogether.) Confirm the startup record shows `mockMode` false. This verifies local configuration only. The server uses Sarvam speech recognition, chat translation with Mayura fallback, and Sarvam speech synthesis.
4. Load the extension following [the setup guide](../extension/README.md). Verify that "Use backup translator" is off. Disclose cloud processing and obtain consent before enabling translation. The app does not do this automatically. A connection failure can restore the original voice. Use WhatsApp mute for privacy and end the call if its state is uncertain.

## Release gates

| Stage | Evidence required before proceeding |
| --- | --- |
| Offline | Run `npm run typecheck`, `npm test`, and the three Chrome suites in CI. Investigate intermittent audio failures. Require isolation between calls, correct mute behavior and no cross-call replay. |
| Paid provider smoke test | With budget approval, run `npm run check:sarvam -- --owner en --only hi`. Require all four synthetic lines to pass. Inspect the transcripts, timestamps and WAVs under `results/sarvam-check`. Listen for wrong voices, clipped words, extra speech and incorrect amounts. Repeat with the intended pair. Synthetic voices cannot establish real accent accuracy. |
| Human evaluation | For each pair, have two bilingual reviewers independently assess at least 100 distinct staged utterances per direction from multiple consenting speakers. Include noisy shops, code-switching, corrections, negations, similar prices, repeated amounts, sizes, percentages and dates. Compare the actual audio heard with the original speech. Count dropped, flagged, late and wrong turns separately. |
| Real devices | On spare numbers test headsets, Bluetooth changes, mute, pop-outs, two tabs, slow networks, reconnects, extension reloads, provider quota exhaustion and calls longer than an hour. Confirm the listener hears the intended voice and no private audio reaches the provider. Review WhatsApp terms and the disclosure process before any pilot. |

Suggested initial acceptance criteria per direction are zero observed privacy incidents or spoken errors in material terms, at least 95% correct usable turns including retries as misses, and p95 end-of-speech to first audible translation within three seconds. These are proposed targets. Record counts, delay distribution, browser and model versions, and reviewer disagreements without customer content. A small clean sample cannot establish a zero error rate.

## Remaining engineering priorities

1. Agree on recovery behavior and a consent workflow before a customer pilot. Test a privacy-first mode that suspends outbound speech until confirmed after a failure. The current automatic original-voice recovery remains active.
2. Mark incomplete audio on buffer overflow, expire stale playback and test interruptions. Validate the association between each amount, product and unit. Ask for written confirmation of all material terms.
3. Pilot with one trained owner and one qualified language pair. Recheck on browser, WhatsApp or provider changes. Stop translation immediately after any unintended disclosure, incorrect material term or unexpected voice switch. Disable the extension, reload WhatsApp and revert to written confirmation until the failure has a passing regression test.

## Repeatable offline failure simulations

Run `npm test` without provider keys. These checks use the real routing and session code with controlled audio or provider responses.

| Scenario | Expected behavior | Evidence |
| --- | --- | --- |
| Two tabs, muted or unidentified calls, switching and ending calls | Only the active, enabled call forwards eligible audio | `test/background.test.ts` |
| Translation or synthesis completes after stop, pause, hang-up or replacement | No stale voice, completed turn or failure notice. No voice request for cancelled text | `test/session.test.ts` exercises both directions and both delay points over 1,000 transitions, repeating 16 combinations |
| A revised quote fails during speech synthesis and the customer asks to repeat | The previous price never plays. Three simultaneous repeat requests require one successful retry | `test/session.test.ts` |
| Changed prices, measures, quantities, percentages and dropped negations | Reject unsafe outputs and verify the valid controls and fallback | `test/commercial-numbers.test.ts` and `test/number-check.test.ts` |
| Speech connection drops, late messages, duplicate final transcript, oversized frame | Ignore the old socket, deduplicate by utterance ID within the current socket and bound replay bytes | `test/sarvam-faults.test.ts` |
| Long digital silence surrounded by faint speech | Send the first 1.1 seconds of zeros at default settings. Preserve even a single nonzero sample | `test/sarvam-faults.test.ts` |

The speech test also advances a simulated clock for one hour using 30 two-second turns, each followed by 118 seconds of zeros. It injects a duplicate final for every turn and closes each idle socket. It requires exactly 30 transcripts, 30 connections and 2,976,000 audio bytes. This exercises the audio path with a fake clock and injected socket events. It does not measure an hour of real network or provider behavior.

### What the cost checks establish

At 16 kHz mono PCM16, 60 seconds of exact zeros represents 1,920,000 bytes. The default endpoint tail sends 35,200 bytes on an open stream. This excludes framing and keepalives. A shop microphone with background noise may never produce digital silence. The stream stays connected, so a service that charges for elapsed connection time may charge the same amount.

The translator cancels the slower request after a valid answer wins. A request already accepted by the service may still be billed. An early insufficient-credit response prevents a second attempt on the same Sarvam account. Explicit repeats reuse the last complete customer-bound audio in memory. No cache is shared between calls.

To measure actual savings, compare matched test calls of the same duration and language pair on the same account. Include a quiet call, a noisy call and a rapid exchange. Reconcile the provider's billed speech duration, text usage and synthesized characters against completed turns. Include failed and retried requests. Reject a change that saves money by clipping a word, losing a turn or changing the meaning.
