# translated-call

Translates WhatsApp calls inside WhatsApp Web. A shop owner starts a normal call; a small popup on the call shows that translation is on,
with a switch and a language list. The customer hears the owner in their own language and needs nothing but WhatsApp.

| | Languages |
|---|---|
| Owner speaks | English, Telugu |
| Customer speaks | Hindi, Tamil, Kannada, Malayalam, Marathi, Bengali, Gujarati, Punjabi, Odia |

**To set it up and use it, follow [`extension/README.md`](extension/README.md).** In short: install Node.js, put a Sarvam key in `.env`,
run `npm install` and `npm start`, load the `extension` folder in Chrome, and try it with a spare number first.

## Before real calls

- **WhatsApp's terms.** The extension changes how WhatsApp Web handles sound, without WhatsApp's approval. WhatsApp could limit or block
  the number. Get legal advice before using it for a business.
- **Every call starts with translation off.** The owner switches it on for a customer; other calls stay normal and nothing is sent.
- **Greetings.** They were written by Claude and need a native speaker's check in each language (`src/languages.ts`).
- **Voices.** Sarvam has no female Tamil voice and no Malayalam or Odia voices, so those borrow one from another language. Listen first, or
  set others under `voices` in the store config.
- **Prices.** Numbers said by the owner, and by Hindi customers, are locked before translation. In the other languages only digits are; a
  price said in words is checked afterwards and marked "Check the number". A line whose number is missing, changed or added is not spoken.
- **Privacy.** Audio goes to Sarvam, and text to Sarvam, Gemini or Claude, depending on which keys are set. Set Sarvam's data retention to
  0 days. The greeting says words are not saved only when `NOTHING_KEPT_CONFIRMED=1` is set (see `.env.example`). This project keeps no names, words or audio, only call times and counts in `metrics/`.

## How it works

[`docs/EXTENSION.md`](docs/EXTENSION.md) describes the parts, the rules they must keep and the messages between them.

| Path | What it does |
|---|---|
| `extension/` | The Chrome extension |
| `src/server.ts` | The server on the owner's computer. Listens on `127.0.0.1:8080` and accepts only this extension |
| `src/session.ts` | One call: greeting first, turn-taking, "say again", echo guard |
| `src/languages.ts` | Languages, voices, greetings and "say again" phrases |
| `src/numbers.ts` | Keeps prices and sizes intact |
| `src/vendors/`, `src/candidates/` | Speech and translation services, and mocks of them |
| `config/store.example.json` | Voices, speaking speeds, words to keep untranslated |
| `scripts/`, `test-set/` | Comparing translators (below) |

In the code, `stylist` is the owner and `shopper` is the customer.

Older documents: [`docs/SPEC.md`](docs/SPEC.md) (pipeline, timing, tests), [`docs/PILOT-PACK.md`](docs/PILOT-PACK.md) (training sheet, privacy
note, checks before a pilot), [`docs/ENGINEERING-PLAN.md`](docs/ENGINEERING-PLAN.md), [`docs/CLIENT-FAQ.md`](docs/CLIENT-FAQ.md).

## For developers

```bash
npm run dev:mock     # no keys: beeps instead of voices, and speech isn't recognised
npm test
npm run test:extension   # in Chrome, with a stand-in WhatsApp call; needs Playwright
npm run typecheck
```

After changing the extension, click its reload button in `chrome://extensions` and reload WhatsApp Web.

### Comparing translators

```bash
npm run bakeoff:dry                    # offline, no keys
npm run models                         # which Sarvam and Gemini models your keys can use
npm run bakeoff -- --limit 5           # quick run; without --limit, all 60 lines
npm run bakeoff -- --only claude-haiku,sarvam-translate
npm run bakeoff -- --raw               # numbers left as words
npm run score -- results/<time> [path/to/filled.csv]
```

Candidates without a key are skipped. For Claude you can run `ant auth login` instead of setting `ANTHROPIC_API_KEY`. For Gemini on Vertex AI, leave
`GEMINI_API_KEY` empty, set `GOOGLE_CLOUD_PROJECT` and sign in with `gcloud`. Each run writes `results/<time>/`: a summary, all outputs, a blind
sheet for native speakers, and `key.json` (don't open it before scoring).
