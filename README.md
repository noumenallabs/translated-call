# translated-call

**Extension-only pilot** · See the [BYOK operator and distribution guide](docs/BROWSER-PILOT.md). The instructions below describe the separate desktop edition.

Translates WhatsApp calls inside WhatsApp Web. A shop owner starts a normal call; a small popup on the call shows that translation is on,
with a switch and a language list. The customer hears the owner in their own language and needs nothing but WhatsApp.

| | Languages |
|---|---|
| Owner speaks | English, Telugu |
| Customer speaks | Hindi, Tamil, Kannada, Malayalam, Marathi, Bengali, Gujarati, Punjabi, Odia |

**To set it up and use it, follow [`extension/README.md`](extension/README.md).** In short: install Node.js, put a Sarvam key in `.env`,
run `npm ci` and `npm start`, load the `extension` folder in Chrome, and try it with a spare number first.

See the [Sarvam rollout plan](docs/SARVAM-ROLLOUT.md) before enabling customer calls.
Compare [speech costs and provider tradeoffs](docs/LOW-COST-SPEECH.md) offline with `npm run speech:compare`.

### Experimental: local translation modes

`npm run start:hybrid` and `npm run start:engines` are experiments for a Linux desktop. They are off unless you start
them, and nobody should use them on a customer call yet. `npm start` does not load them.

The [hybrid gateway](docs/HYBRID.md) runs recognition and translation locally and uses Bulbul for new speech. The
[two-engine mode](docs/adr/README.md) adds Gemini Live 1 as a Premium choice. What the local models return is spoken as it is, like
the online translation: a wrong or missing price is not caught. The speech recognizer they use, TinyASR, is GPL-3.0-or-later. It is not in this
repository or in the npm packages: `scripts/local/setup.py` downloads it. Review its terms before giving anyone a copy
that includes it. See the [release checks](docs/adr/005-release.md) first.

## Before real calls

- **WhatsApp's terms.** The extension changes how WhatsApp Web handles sound, without WhatsApp's approval. WhatsApp could limit or block
  the number. Get legal advice before using it for a business.
- **Every call starts with translation off.** The owner switches it on for a customer; other calls stay normal and nothing is sent.
- **No greeting.** Nothing on the call tells the customer that a computer translates or where their words go. The owner has to say it.
- **Voices.** Each language has a voice of its own. Listen first, or
  set others under `voices` in the store config.
- **Prices.** Translations are spoken as the vendor returns them. Nothing checks numbers, prices or a "not", and no warning is shown.
  Confirm commercial details in writing.
- **Privacy.** Audio and text go to Sarvam or to Google, whichever is translating (Sarvam, or Google while the backup translator is on). Set Sarvam's data retention to
  0 days. This project keeps no names, words or audio, only call times,
  counts, costs and a technical log of sound levels in `metrics/`.

## How it works

[`docs/EXTENSION.md`](docs/EXTENSION.md) describes the parts, the rules they must keep and the messages between them.

| Path | What it does |
|---|---|
| `extension/` | The Chrome extension |
| `src/server.ts` | The server on the owner's computer. Listens on `127.0.0.1:8080` and accepts only this extension |
| `src/session.ts` | One call: turn-taking, echo guard |
| `src/languages.ts` | Languages, voices and fixed lines |
| `src/numbers.ts` | Reads numbers for line-joining, echo normalization and offline bake-off/scoring (not runtime translation checks) |
| `src/prices.ts` | What the services charge, for the cost in the popup |
| `src/vendors/`, `src/candidates/` | Speech and translation services, and mocks of them |
| `src/hosted/` | The same server for several clients, with access keys ([`docs/HOSTING.md`](docs/HOSTING.md)) |
| `config/store.example.json` | Voices, speaking speeds, and bake-off store words (not sent to live Sarvam, Gemini, or local translators) |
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
npm run check:sarvam -- --dictate      # the Sarvam option on the real service; paid, needs the owner's approval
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
