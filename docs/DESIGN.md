# Design principles

Points marked (assumed) were inferred from the code and need the owner to confirm them.

- The popup is a guest in WhatsApp's call screen: small, quiet, and never over WhatsApp's own controls.
- It uses WhatsApp's dark call colours in both themes. Green means translating, grey means off, amber means a problem.
- The pill shows three things: whether translation is on, the languages, and the switch.
- Above it, only while there is something: the last two lines that were said, and a price that needs one press.
- Messages are one short line saying what is happening to the call now.
- Everything works by keyboard and screen reader, and animation stops when the user prefers reduced motion.
- It stays usable in WhatsApp's small pop-out window.
- Keep its styles isolated so that WhatsApp and the popup cannot affect each other.
