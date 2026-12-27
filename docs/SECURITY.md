# Security principles

Points marked (assumed) were inferred from the code and need the owner to confirm them.

**Protect:** call audio, what was said, who was called, and the provider API keys.

**Boundaries**

- The server listens only on `127.0.0.1` and accepts only this extension. Keep both checks.
- Keys stay in `.env` on the owner's computer and never reach the extension or the page.
- The WhatsApp page is untrusted. Validate every message that comes from it.
- Audio and text go to Sarvam, and only while translation is on.
- Nothing on the call tells the customer that it is translated (Hemanth removed the spoken notice on 24 Dec 2026). The owner has to.
- The last lines of a call are held in memory for the popup, never written, and dropped when it ends. They are shown as text, never as markup.
- Volunteers' recordings for scoring never go into this repository, which is public, or into GitHub Actions.
- Logs and `metrics/` hold times and counts only.

**Realistic threats:** another website or program reaching the local server, keys being committed or logged, and audio being sent when the owner believes translation is off.

**Out of scope:** malware on the owner's computer, and what WhatsApp or the providers do on their own systems. (assumed)

**Needs the owner's approval:** calling anyone, a new provider, storing any call content, adding a spoken notice, wider extension permissions, and paid test runs.
