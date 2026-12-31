# ADR 006 · A separately packaged, owner-operated browser pilot

Accepted for engineering evaluation. This decision changes credential ownership for the pilot only. Existing desktop and hosted gateway installations keep their settings and entry points.

## Context and decision

Ten independent shops want a single Chrome install, their own provider accounts and no server on the counter. Two hours per shop per day gives at least 600 call hours in a 30-day month. A relay would make our service responsible for both directions of audio throughout those calls. Instead, the browser sends audio to Sarvam. Our service admits a device and coordinates a lease. The shop pays Sarvam directly. This does not make calls free.

The pilot is a distinct MV3 package. It reuses the desktop page hook, language source and audio formats. It has a separate browser-native provider implementation, so compatibility must be checked against both implementations when Sarvam changes. A port handles only call events and bounded audio. There is no desktop discovery, runtime download, Gemini fallback or demo provider. The service worker owns the provider connections. It needs no DOM, offscreen document or microphone permission. WhatsApp obtains the microphone through the browser's existing permission flow. The design depends on WhatsApp internals and Chrome 120 or later.

## Consent and trust boundaries

1. A user pastes an invite into the extension action and then saves a personal Sarvam key. The Worker sees the invite and issues a bearer token. Key entry triggers no provider request.
2. The service worker stores both credentials in a single IndexedDB transaction. A fresh non-extractable AES-GCM key and 96-bit IV protect each write. Authenticated data binds the record to the extension ID, schema and local installation nonce. There is no sync, password recovery or plaintext migration. The key and ciphertext share a trust boundary. An unlocked profile, extension compromise, debugger or local administrator can use the credentials. Use a dedicated OS account and encrypted disk. Delete locally and rotate at Sarvam after suspected exposure.
3. WhatsApp and the MAIN script share a world. Scripts there can read or forge page events, including synthetic speech, during an authorized session. The isolated relay filters event shape, source, origin and size. The worker limits input rate, chooses the destination, never accepts URLs from the page, and requires an extension-origin action associated with a fresh call handle. This constrains exposure without authenticating the contents of the page. Page messages cannot supply credentials or authorize a start. A malicious modified extension can bypass operator admission using its own provider key.
4. The operator explains both audio directions, provider processing and costs. After everyone agrees, the operator selects two languages, checks consent and starts. The pilot rejects ambiguous calls, unknown mute state, missing identity and a raw mic. Changing calls, losing the port, stale heartbeats, an unreadable mute or mute itself stops processing. Reconnection never implies consent. Ordinary call audio may resume when translation stops. Check the badge and communicate failures to the other party.
5. No call history, raw speech, keys, device identifiers or transcripts go to analytics. The popup shows local estimated PAYG usage for the current or most recent translation session while the service worker lives. Amounts can omit provider rounding, changed rates or work billed after cancellation. Use Sarvam's dashboard for actual credit. WebSocket authentication uses a sensitive subprotocol. Never export network captures.

## Audio lifecycle

Audio uses 16 kHz mono PCM16 in 40 ms frames. A two-second burst allowance per side limits forged or backlogged input. The [engine decision](../../pilot/engine/ADR.md) describes speech detection, translation, streaming synthesis and interruption. VAD and overlapping speech are quality tradeoffs. New speech can cancel a genuine line. Use a headset to minimize acoustic feedback. There are no numeric overrides or automatic greetings.

The player stops on excessive backlog, missing output or suspended audio. It clears scheduled sources before resumption. If the mixer suspends, the hook attempts to replace an observed WebRTC sender's mixed track with its real mic and mirrors mute state. Senders outside the observed APIs and rejected replacements can leave silence. On failure, end the call and reload. Never assume every WhatsApp build uses the same sender path. A backgrounded or sleeping browser can drop a session. A fresh start is safer than replaying audio or silently restarting billing.

## Alternatives and evidence

A local helper would keep credentials outside Chrome but adds installation and updates. A managed gateway centralizes revocation and improves provider compatibility at the cost of media custody, capacity and latency. Reopen this choice if browser authentication fails, WhatsApp changes its audio graph, or shared computers become necessary. A passphrase is deliberately omitted for this owner-only pilot.

Offline tests verify the synthetic boundary and resource cleanup. They cannot establish live WebSocket negotiation, actual voice quality, consent compliance, billing or behavior on a real WhatsApp account. Use the [release gates](../BROWSER-PILOT.md) before inviting anyone.
