# translated-call

Translates WhatsApp Web calls. A Chrome extension (`extension/`) captures the call audio, and a local Node server (`src/server.ts`) runs translation. Node 22.18 or later runs the TypeScript directly, with no build step.

## Read first

- `docs/EXTENSION.md`: how the parts fit and the rules that must hold
- `docs/PRODUCT.md`, `docs/DESIGN.md` and `docs/SECURITY.md`

## Conventions

- In the server's messages the owner is `stylist` and the customer is `shopper`.
- `src/languages.ts` is the source for languages, voices and greetings. The popup's list must match it.
- `src/numbers.ts` reads numbers for line timing and echo. It does not check translations. Add a test for every change to it.

## Checks

Before calling work finished, use the `verify` skill in `.claude/skills/verify/`.
