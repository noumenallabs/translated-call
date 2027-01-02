# Design principles

Points marked (assumed) were inferred from the code and need the owner to confirm them.

- The popup is a guest in WhatsApp's call screen: small, quiet, and never over WhatsApp's own controls.
- It looks like part of WhatsApp. On the call it uses the dark call colours in both themes; beside the chats and on its own
  pages it follows WhatsApp's light or dark, as the voice messages do. Green means translating, amber means a problem.
- The card says what the customer speaks, what is happening, and offers one control: a Translate button when off, a switch
  when on. It keeps one height. Subtitles are one button away, and the whole conversation is on the subtitles.
- Nothing is preselected. The customer's language is asked once for each chat and shared by calls and voice messages.
- The sheet opens beside the card, never over it, so the status and the off switch stay in reach.
- The status line says what is happening to the call now, and a problem takes its place in amber. The language stays. A
  problem says what the customer hears now, and offers no button that can't help.
- No vendor or model names. The second translator is "backup", for one call at a time, with its cost said.
- Everything works by keyboard and screen reader, and animation stops when the user prefers reduced motion.
- It stays usable in WhatsApp's small pop-out window.
- Keep its styles isolated so that WhatsApp and the popup cannot affect each other.
