---
name: verify
description: Check a change to the WhatsApp call translator with its tests, the extension tests and the server in mock mode. Use after changing src, extension or language data, and before calling work finished.
---

# Verify translated-call

```sh
npm ci
npm run typecheck
npm test
npm run test:extension   # real browser; run it alone
npm run dev:mock         # server on 127.0.0.1:8080 with no API keys
```

`test:extension` measures live audio timing. Running other heavy work at the same time makes it fail, so rerun it alone before treating a failure as real.

## By change

- Anything that affects a call: check it against "Rules that must hold" in `docs/EXTENSION.md`.
- Whether a line is whole, or lost a "no": `test/session.test.ts`, `test/meaning.test.ts` and the lines in `scoring/lines.ts`.
- Numbers or prices: `test/numbers.test.ts` and `test/number-check.test.ts` must cover the new case.
- Languages: the popup list must match `src/languages.ts`. New wording needs a native speaker; say so.

## What this cannot show

Mock mode does not prove translation quality, and nothing here places a real WhatsApp call. If a change affects either, say that a call to a spare number is still needed.

## Never

- Call a customer, or use a real customer's voice, name or number.
- Commit `.env` or print a key.
- Run `npm run bakeoff`, `npm run measure` or `npm run check:sarvam` without approval, or put the label "measure" on a pull request. They use paid APIs.
- Put a recording of a person into this public repository or GitHub Actions.

## Baseline

27 December 2026: 189 of 189 tests and the type check passed. GitHub runs every test, the Chrome ones included, on each pull request (`.github/workflows/tests.yml`).
