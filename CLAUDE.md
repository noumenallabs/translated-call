# translated-call

Translates WhatsApp Web calls. A Chrome extension (`extension/`) captures the call audio, and a local Node server (`src/server.ts`) runs translation. Node 22.18 or later runs the TypeScript directly, with no build step.

## Read first

- `docs/EXTENSION.md`: how the parts fit and the rules that must hold
- `docs/PRODUCT.md`, `docs/DESIGN.md` and `docs/SECURITY.md`

## Conventions

- In the server's messages the owner is `stylist` and the customer is `shopper`.
- `src/languages.ts` is the source for languages and voices. The popup's list must match it.
- `src/numbers.ts` protects prices and sizes. Add a test for every change to it.
- `src/line.ts` decides when a line is whole, `src/meaning.ts` whether a translation kept or lost a "no". Same rule: a test for every change.
- A line that may be wrong is never spoken. It is shown, and the owner is told what to do.

## Checks

Before calling work finished, use the `verify` skill in `.claude/skills/verify/`.
