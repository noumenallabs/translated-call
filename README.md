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
- **No spoken notice.** Nothing on the call tells the customer that a computer translates or where their words go. The owner has to say it.
- **Voices.** Each language has a voice of its own. Listen first, or
  set others under `voices` in the store config.
- **Prices.** A line whose number is missing, changed or added is not spoken. When a price can be heard in two ways ("eighteen five"),
  the popup asks the owner which one it is before anything is said.
- **Meaning.** A translation that lost or gained a "no" is asked for from a second translator, and not spoken unless both agree. Other mistakes in meaning are not caught.
- **Privacy.** Audio and text go to Sarvam. Set its data retention to 0 days. The last lines show on the popup during the call and are
  gone after it. This project keeps no names, words or audio, only call times and counts in `metrics/`.

## How it works

[`docs/EXTENSION.md`](docs/EXTENSION.md) describes the parts, the rules they must keep and the messages between them.

| Path | What it does |
|---|---|
| `extension/` | The Chrome extension |
| `src/server.ts` | The server on the owner's computer. Listens on `127.0.0.1:8080` and accepts only this extension |
| `src/session.ts` | One call: every line from the ear to the voice, prices asked about, "say again", echo guard |
| `src/languages.ts` | Languages, voices and "say again" phrases |
| `src/line.ts` | Whether a line is whole, and putting a price said with a pause back together |
| `src/numbers.ts` | Keeps prices and sizes intact, and says when one can be read in two ways |
| `src/meaning.ts` | Whether a translation lost or gained a "no" |
| `src/vendors/`, `src/candidates/` | Speech and translation services, and mocks of them |
| `config/store.example.json` | Voices, speaking speeds, words to keep untranslated |
| `scripts/`, `test-set/` | Measuring calls and comparing translators (below) |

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

### Measuring calls

How good a version is, on 300 recorded or made-up lines against the pass mark: [`docs/SCORING.md`](docs/SCORING.md).

### Comparing translators

```bash
npm run bakeoff:dry                    # offline, no keys
npm run check:sarvam -- --dictate      # every language pair on the real service; paid, needs the owner's approval
npm run models                         # which Sarvam and Gemini models your keys can use
npm run bakeoff -- --limit 5           # quick run; without --limit, all 60 lines
npm run bakeoff -- --only claude-haiku,sarvam-translate
npm run bakeoff -- --raw               # numbers left as words
npm run score -- results/<time> [path/to/filled.csv]
```

`check:sarvam` sends made-up lines, spoken by Sarvam's voices, through the translator both ways in every language pair, and
writes what was heard and said, whether the price survived, the delay and the voices to `results/sarvam-check/`. `--owner en`
and `--only hi,ta` narrow it; `--dictate` adds Sarvam's one-step Dictate on the same audio, to compare. In a cloud session,
set `NODE_USE_ENV_PROXY=1`.

Candidates without a key are skipped. For Claude you can run `ant auth login` instead of setting `ANTHROPIC_API_KEY`. For Gemini on Vertex AI, leave
`GEMINI_API_KEY` empty, set `GOOGLE_CLOUD_PROJECT` and sign in with `gcloud`. Each run writes `results/<time>/`: a summary, all outputs, a blind
sheet for native speakers, and `key.json` (don't open it before scoring).
