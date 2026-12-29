# ADR 002 · Gemini Live 1 for Premium

**Status** Experimental.

## Context and decision

Premium should preserve natural speech and remove the separate recognition, text translation and synthesis hops. The earlier English and Hindi comparison in the adapter motivated Live 1. Forty examples cannot establish commercial performance across accents, noise or other languages.

Premium uses the same direct WebSocket adapter as the backup translator (`src/vendors/gemini-live.ts`), with the model fixed to gemini-live-1 and no fallback to another model. Moving to the `@google/genai` SDK was tried and not adopted: a connection whose setup stalled could not be closed through it.

A second connection per direction may open once the first has taken its utterance and another is queued, so a direction can use two sessions. Check account concurrency and cost before use. Premium disables separate back-translation and synthetic greetings.

The interpreter can still respond to a request, miss a price or change a negation. The Economy number checks do not apply to direct speech.
