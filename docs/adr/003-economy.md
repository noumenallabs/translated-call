# ADR 003 · Keep Economy recognition and translation on the workstation

**Status** Accepted for controlled evaluation. Qualification is per language pair and direction.

## Context

The expense of streaming both sides of a call includes quiet time. Recognition and translation can run locally on the intended Linux workstation. The more consequential risk in a shop is a plausible translation that changes an amount, a commitment or a negative. Raw model throughput cannot establish that a transaction is safe.

## Decision and data flow

| Stage | Input and output | Failure handling |
| --- | --- | --- |
| Capture and Silero VAD | 16 kHz mono PCM16, 32 ms windows, 320 ms onset history and 640 ms trailing quiet | End an overlong stream at the 20-second bound. Keep incomplete digits out of translation. |
| TinyASR and TinyLID | Final text in the chosen customer language. Telugu owner mode stays fixed. English owner mode can switch to Telugu above the 0.8 threshold. | Withhold unsuccessful recognition. A language guess is fallible, especially with names and mixed scripts. |
| Fixed price grammar | Complete, recognized INR price statements with known templates | Reject malformed grouping. Only use the grammar in the Indian shop context. |
| IndicTrans2 INT8 | English to Indic or Indic to English. Other pairs pivot through English. | Check number preservation at each step. Drop unverified output. The outer translation deadline includes both steps. |
| Synthesis | An exact approved local clip or a Bulbul request for the translated text | Apply [ADR 004](004-voice.md). Do not send the original microphone stream. |

Back-translation is optional local work for owner subtitles. It uses the same translation resources and may increase contention. A back-translation that resembles the original is insufficient evidence of accuracy.

## Why the pivot and fixed rules exist

The direct Indic-to-Indic model omitted the price in all 18 examples in the original Telugu-target set. The pivot preserved some numbers but invented a purchase on two examples. A narrow deterministic path produced 17 intended results and refused one malformed input. After correcting the grouping, 18 passed. The rules were developed against these examples. Use an independent held-out set for release.

The gateway verifies recognized numbers. It cannot infer whether the recognizer heard the amount correctly. The checks can also miss altered units, recipients and negation. Confirm prices, account numbers and payment instructions by read-back or a separate written channel before acting. Exclude multi-currency transactions until currency handling is validated.

## Process ownership

The gateway starts one recognition and one translation worker with restricted environments. Model files are loaded from the configured local directory. The workers exchange newline-delimited messages with correlation IDs over private pipes. Each has one in-flight job. The queues admit at most 384 waiting recognition jobs and eight waiting translation jobs. Each worker has 120 seconds to start and 15 seconds per dispatched job. These are failure bounds, not latency goals.

An invalid response ID, broken pipe or worker deadline terminates the worker and rejects outstanding requests. Cancelled queued work is skipped. Late results from cancelled work are discarded. On worker failure stop translation, restore normal voice, restart the gateway and rerun the offline check. Automatic restart would need an explicit strategy for resetting VAD and pending turns. No live session is migrated to a paid recognizer.

## Alternatives, evidence and rollback

The existing cloud-only Sarvam route remains useful on machines without native dependencies. It exposes more data and charges for additional stages. A mixed cloud race would incur speculative charges. A single in-process native runtime would complicate cancellation and crash recovery.

[Hybrid setup and measurements](../HYBRID.md) describes the pinned assets, the synthetic Bengali-to-Telugu smoke test and the limited clean-audio sample. Check TinyASR GPL obligations, corresponding source, model conversion provenance and redistribution rights before shipping a bundle. The worker boundary provides process isolation and carries no automatic licensing exemption.
