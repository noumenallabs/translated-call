# ADR 002 · Use the Google Gen AI SDK for Premium

**Status** Experimental for the two-engine desktop. SDK transport applies to all Live users, the backup translator included. The fixed model policy applies to the two-engine desktop.

## Context and decision

Premium should preserve natural speech and remove the separate recognition, text translation and synthesis hops. The earlier English and Hindi comparison in the adapter motivated Live 1. Forty examples cannot establish commercial performance across accents, noise or other languages. Premium is a routing choice with quality still to be measured.

The gateway uses the pinned `@google/genai` package and the Gemini Developer API v1beta endpoint. Each direction gets its own source, target, voice, interpreter instruction and transcript language tags. Audio enters as mono PCM16 at 16 kHz. The SDK handles setup and realtime inputs. The gateway delivers the returned audio at its declared rate. The popup and content scripts never receive the Google key.

### Session lifecycle

1. Create a connection identity and set the setup deadline. The SDK can deliver setupComplete before connect resolves. Hold early messages until the writable session is attached. A late connection whose owner has gone away is closed. Ignore callbacks from superseded connections.
2. Keep local turn detection for Live 1. Explicit activity markers prevent the next utterance from interrupting an answer. A second connection per direction may open once the primary has taken its first utterance and another is queued. Racing both connections during setup can waste quota and put the first response on the wrong connection. This can consume up to four concurrent sessions. Check account concurrency and cost before rollout.
3. Keep response order, retract invalid partial speech and suppress unsupported model commentary. Where a connection drops mid-answer, retain the existing bounded retry of an unanswered utterance. Retrying can incur additional usage. Silence alone should not restart a closed connection.
4. Handle goAway at a turn boundary when possible. A quota refusal or exhausted retries stop Premium. A legacy deployment may still use its configured model fallback. No Premium utterance is replayed into Economy.
5. Close both directions on call end. Live captions come from the SDK. Premium disables separate back-translation and synthetic greetings. Replay uses buffered audio only.

### Boundaries

The SDK sends the key in the connection URL. Never collect full URLs, SDK error text or WebSocket payloads in telemetry. The close code and the first 200 characters of Google's reason are logged, as before. Configure outbound proxies accordingly. The test endpoint override accepts only loopback.

`live.connect` settles only after Google answers the setup, gives no session before that and does not act on `abortSignal`. To close a connection that stalls, the adapter keeps the socket the client's socket factory makes. That factory is not part of the SDK's public API, so the package version is pinned and `test/gemini-live.test.ts` fails if a stalled connection stays open.

Session resumption is off. This provides no assurance about provider retention. Check the account terms separately. The interpreter can still respond to a request, miss a price or change a negation. Neither mode checks numbers.

## Alternatives, verification and rollback

Hand-written protocol messages worked but duplicated SDK compatibility work. Full cloud transcription plus MT and Bulbul would duplicate paid processing and introduce extra handoffs. Preserve application turn ordering and accounting while delegating the wire protocol to the SDK.

`test/gemini-live.test.ts` uses the real SDK with a loopback peer to check setup, authentication, transcript settings, audio, turn ordering, usage, quota and retry behavior. Run these tests on every SDK upgrade. A mock cannot validate model access, pronunciation or actual pricing. Disable Premium with the hybrid-only entry point if these checks fail. Rolling back a shared SDK regression also requires restoring the previous adapter and package lock.
