# Security principles

Points marked (assumed) were inferred from the code and need the owner to confirm them.

**Protect:** call audio, what was said, who was called, and the provider API keys.

**Boundaries**

- The server listens only on `127.0.0.1` and accepts only this extension. Keep both checks.
- The hosted server (`src/hosted/`, see `HOSTING.md`) is the exception: it listens on the network, behind TLS, and reads nothing from a connection until its access key passes. Clients never share a provider key by accident, records or call ids.
- Provider keys stay in `.env` on the owner's computer, or in the host's secrets, and never reach the extension or the page. An access key is stored only by the extension; the server keeps its hash.
- The extension-only edition (`pilot/`, see `BROWSER-PILOT.md`) is the second exception: the shop's own Sarvam key is kept in the extension, encrypted, and used from its service worker. It never reaches the WhatsApp page or the access service. Anyone who controls the browser profile can recover it.
- The WhatsApp page is untrusted. Validate every message that comes from it.
- Audio goes to Sarvam or Gemini, and text to the chosen translator, only while translation is on. For the "Customer hears" subtitle, text also goes to the text translator (Sarvam when it has a key) when a Gemini model is chosen.
- The extension sends both sides immediately when enabled on a connected call. The owner must disclose processing and obtain consent before switching on. There is no automatic notice or consent check.
- A voice message goes to Sarvam only when the owner presses Translate, and a reply only when they press Done. It is sent
  in the chat only when they press Send. Nothing of either is stored. With "This computer" chosen, only the text to translate
  goes to Sarvam. With "Fully offline", nothing of a voice message leaves the computer to be worked on, and a failure never
  falls back to Sarvam. Sending the reply still goes through WhatsApp.
  The extension keeps which language each chat speaks,
  by a fingerprint of the chat's id. A phone number can be guessed back from such a fingerprint, so it is not anonymous.
- `POST /note` takes requests from this extension on this computer only, like the call socket.
- Logs and `metrics/` hold times and counts only.

**Realistic threats:** another website or program reaching the local server, keys being committed or logged, and audio being sent when the owner believes translation is off.

**Out of scope:** malware on the owner's computer, and what WhatsApp or the providers do on their own systems. (assumed)

**Needs the owner's approval:** calling anyone, a new provider, storing any call content, changing the spoken notice, wider extension permissions, and paid test runs.
