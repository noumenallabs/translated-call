# Design principles

Points marked (assumed) were inferred from the code and need the owner to confirm them.

- The popup is a guest in WhatsApp's call screen: small, quiet, and never over WhatsApp's own controls.
- It uses WhatsApp's dark call colours in both themes. Green means translating, grey means off, amber means a problem.
- The card shows three things: the languages, one status line and the switch. Subtitles and the whole conversation are one button away.
- The status line says what is happening to the call now, and a problem takes its place in amber. The languages stay.
- No vendor or model names. The second translator is "backup", for one call at a time, with its cost said.
- Everything works by keyboard and screen reader, and animation stops when the user prefers reduced motion.
- It stays usable in WhatsApp's small pop-out window.
- Keep its styles isolated so that WhatsApp and the popup cannot affect each other.
