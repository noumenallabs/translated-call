# ADR 001 · Keep the call independent of its translation engine

**Status** Accepted for the two-engine desktop.

## Context

WhatsApp carries the call. The extension owns capture, mute, playback and the return to ordinary audio. Replacing that call with a separate room would require the customer to join another service. Two independent implementations of capture would duplicate echo handling, reconnect logic and consent controls. An automatic provider change could disclose speech to a new processor and change the bill mid-sentence.

## Contract

A single loopback gateway authenticates the extension origin and hosts at most one active translated call in this mode. It can handle multiple idle sockets. A competing start receives `call_busy` before any paid or local stream opens. This is a workstation limit. It gives the two serial model workers a predictable workload.

| Message or event | Meaning |
| --- | --- |
| session.ready with tiers true | The popup uses the two-engine labels. noKey also lists disabled legacy models. |
| call.start with model sarvam or omitted | Economy. The historical wire identifier survives for compatibility. Only synthesis may reach Sarvam. |
| call.start with model gemini-live-1 | Premium in both directions. A failed direction ends translation for the call. |
| Unsupported model or language | Reject before opening a stream. Never replay pending sound to another engine. |
| call.greeting_done | Open the customer direction. The extension sends this immediately and provides no spoken consent announcement. |
| call.end followed by call.start | A new session for a deliberate switch or a reconnect. parentCallId links estimates while the process retains the record. |

The engine selection lasts one call. The extension stores its switch in Chrome session storage for worker restarts. A new call starts with translation off and Economy selected. With Premium active, the menu disables Odia. With Odia selected, Premium is unavailable. The gateway checks independently. Clients without tier support can use the historical wire values but their labels can be misleading. Upgrade the extension and gateway together.

## Alternatives and consequences

A single cheapest-vendor router would obscure provider choice. A second always-on engine would duplicate inference and billable audio. Both were rejected. Full Sarvam remains an operator-selected deployment via `npm run start:sarvam`. Switching to it requires ending translation, explaining the additional disclosure and restarting. No automatic cloud ASR or translation failover is authorized.

Both workers are warmed before the desktop listens, even if the first call will use Premium. This increases cold startup time and couples availability at startup. For a workstation without local assets, use a separately configured existing deployment. The hosted service has separate tenancy and admission controls. It does not inherit this route by configuration.

## Verification and rollback

`test/background.test.ts` drives the extension worker against a loopback gateway, including competing starts and switching. `test/engines.test.ts` checks omitted models, rejected pairs and failure isolation. The popup tests cover legacy labels and tier-specific disclosure. Revert the entry point to the previous deployment and restore its matching extension after ending active calls. Do not transfer queued speech.
