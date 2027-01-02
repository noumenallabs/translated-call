# ADR 006 · A separately packaged, owner-operated browser edition

Accepted for engineering evaluation. Each shop uses its own Sarvam key. Existing desktop and hosted gateway installations keep their settings and entry points.

## Context and decision

Shops want a single Chrome install, their own provider accounts and no server on the counter, and we want no server bill for their calls. A relay would make our service carry both directions of audio for every call. Instead the browser sends audio to Sarvam, and our free-tier service only admits a device and coordinates a lease. The shop pays Sarvam directly. This does not make calls free.

The edition is a distinct MV3 package of the same extension. `page.js`, `relay.js`, `popup.js` and `background.js` are the desktop files. The translator they talk to is the server's own `CallSession` with the same Sarvam vendors, bundled into the service worker (`pilot/gateway.ts`), so line timing, echo protection, retries and the fallback translator behave the same and are fixed once. The first pilot had its own, smaller call engine. It dropped lines on noise and had no echo protection, and every fix would have had to be made twice.

The cost of sharing is that `CallSession` and what it imports must run in a service worker. The build supplies stand-ins for `Buffer`, `crypto`, `path` and `fs`. No metrics are written. There is no desktop discovery, Gemini backup or demo provider.

## Trust boundaries

1. A user opens the setup page, pastes an invitation and then saves a Sarvam key. The access service sees the invitation and issues a bearer token. Saving a key makes no provider request.
2. Both credentials are stored in one IndexedDB record under a fresh non-extractable AES-GCM key and 96-bit IV, bound to the extension ID and a local installation nonce. Nothing is synced. The key and ciphertext share a trust boundary: an unlocked profile, a compromised extension, a debugger or a local administrator can use them.
3. WhatsApp's scripts share a world with `page.js` and can forge its messages, including sound during a call that has translation on. Messages from the page cannot supply credentials or read them.
4. Every call starts with translation off. The owner tells the other side and switches it on with the switch on the call, as in the desktop edition (`docs/SECURITY.md`).
5. No recordings or transcripts are kept. The popup shows the estimated cost of the current call. Use Sarvam's dashboard for actual credit.

## Alternatives and evidence

A local helper would keep credentials outside Chrome but adds installation and updates. A managed gateway centralizes revocation at the cost of media custody, capacity and a monthly bill. Reopen this choice if browser authentication fails, WhatsApp changes its audio graph, or shared computers become necessary. A passphrase is deliberately omitted for this owner-only pilot.

Tests with a stand-in Sarvam and a stand-in call show the packaged extension translating both ways and stopping when access is revoked. They cannot establish live connection to Sarvam from a browser, voice quality, billing or behavior on a real WhatsApp account. Use the [release gates](../BROWSER-PILOT.md) before inviting anyone.
